import type { SurfaceConfig } from '../surface/config'
import type { Id, WorkspaceId, WorkspaceView } from '@/wire'
import { cwd as processCwd } from 'node:process'
import { Array, Console, Context, Effect, FileSystem, Option, Path, Record, Schema, String as Str, Terminal } from 'effect'
import { Argument, Command, Flag, Prompt } from 'effect/cli'
import { Fault, Id as IdSchema, resolveAnchorPaths, Text, WorkspaceId as WorkspaceIdSchema } from '@/wire'
import {
  buildPiArgsForPreset,
  discoverWorkspaceConfig,
  filterPiPresets,
  loadConfiguredPresets,
  loadSurfaceConfig,
  resolveEffectiveHerdrSession,
  resolvePresetOption,
  saveSurfaceConfig,
  SurfaceConfig as SurfaceConfigSchema,
} from '../surface/config'
import { TerminalSurface } from '../surface/terminal'
import { CliTty, withUdsClient } from './common'
import { ensureDaemonRunning } from './daemon-commands'

const decodeText = Schema.decodeEffect(Text)
const decodeWorkspaceIdOption = Schema.decodeUnknownOption(WorkspaceIdSchema)
const encodeSurfacePretty = Schema.encodeEffect(Schema.fromJsonString(SurfaceConfigSchema, { space: 2 }))

interface SurfaceSelectChoice<A> {
  readonly title: string
  readonly value: A
  readonly description?: string | undefined
}

export interface CliSurfacePromptShape {
  readonly select: <A>(
    message: string,
    choices: ReadonlyArray<SurfaceSelectChoice<A>>,
  ) => Effect.Effect<Option.Option<A>>
}

export class CliSurfacePrompt extends Context.Service<CliSurfacePrompt, CliSurfacePromptShape>()(
  'anchor/hosts/cli/surface-commands/CliSurfacePrompt',
) {}

export const makeDefaultCliSurfacePrompt = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const term = yield* Terminal.Terminal
  return CliSurfacePrompt.of({
    select: (message, choices) =>
      Prompt.Select({
        message,
        choices: Array.map(choices, c => ({
          title: c.title,
          value: c.value,
          ...(c.description !== undefined
            ? { description: c.description }
            : {}),
        })),
      }).pipe(
        Prompt.run,
        Effect.option,
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(Terminal.Terminal, term),
      ),
  })
})

interface ResolvedSurfaceWorkspace {
  readonly workspaceId: WorkspaceId
  readonly rootPath: string
  readonly herdrSession?: string | undefined
}

function attachRegisteredSession(
  surfaceConfig: SurfaceConfig,
  workspaceId: WorkspaceId,
  rootPath: string,
): ResolvedSurfaceWorkspace {
  const reg = Record.get(surfaceConfig.workspaces, workspaceId)
  return {
    workspaceId,
    rootPath,
    herdrSession: Option.isSome(reg)
      ? reg.value.herdrSession
      : undefined,
  }
}

export function formatPlainCrewText(view: WorkspaceView): string {
  const fmLabel = view.firstmateLease !== undefined
    ? `Firstmate g${view.firstmateLease.leaseGen} (${view.firstmatePresence?.status ?? 'offline'})`
    : 'Firstmate offline'
  const lines: Array<string> = [
    `Anchor Crew · ${view.workspaceId} · rev ${view.revision} · ${fmLabel}`,
    `--- Inbox (${view.inbox.length}) ---`,
  ]
  if (view.inbox.length === 0) {
    lines.push('  (empty)')
  }
  else {
    for (const item of view.inbox) {
      switch (item._tag) {
        case 'AskWaitingUser':
          lines.push(`  [Ask] ${item.askId}: ${item.question}`)
          break
        case 'DeliverWaitingUser':
          lines.push(`  [Deliver] ${item.deliverId} (${item.trackId}): ${item.body}`)
          break
        case 'WakeNeedsRelay':
          lines.push(`  [Relay] ${item.wakeId}: ${item.reason}`)
          break
        case 'WakeUnknownCheck':
          lines.push(`  [Check] ${item.wakeId}: ${item.reason}`)
          break
        case 'NoticeUnacked':
          lines.push(`  [Notice/${item.kind}] ${item.noticeId}: ${item.summary}`)
          break
      }
    }
  }
  lines.push(`--- Now (${view.mates.length} mates) ---`)
  if (view.mates.length === 0) {
    lines.push('  (no active mates)')
  }
  else {
    for (const m of view.mates) {
      const host = m.assignment !== undefined
        ? `g${m.assignment.generation} ${m.assignment.state._tag}`
        : 'unassigned'
      const trackPart = m.activeTrack !== undefined
        ? `track=${m.activeTrack.trackId} (${m.activeTrack.title})`
        : m.mate.mandate
      lines.push(`  [${m.mate.standing ? 'standing' : 'task'}] ${m.mate.mateId} · ${trackPart} (${host}, ${m.presence?.status ?? 'offline'})`)
    }
  }
  return Array.join(lines, '\n')
}

const resolveHumanWorkspace = Effect.fn('hosts/cli/surface/resolveHumanWorkspace')(function* (options: {
  readonly surfaceConfig: SurfaceConfig
  readonly explicitWorkspace?: string | undefined
  readonly fromHerdrActive?: boolean | undefined
  readonly allowPrompt: boolean
  readonly cwd?: string | undefined
}) {
  const path = yield* Path.Path
  const tty = yield* CliTty
  const terminalSurface = yield* TerminalSurface
  const prompt = yield* CliSurfacePrompt
  const { surfaceConfig } = options

  if (options.explicitWorkspace !== undefined && Str.trim(options.explicitWorkspace).length > 0) {
    const raw = Str.trim(options.explicitWorkspace)
    const wsIdOpt = decodeWorkspaceIdOption(raw)
    if (Option.isSome(wsIdOpt)) {
      const reg = Record.get(surfaceConfig.workspaces, wsIdOpt.value)
      if (Option.isSome(reg)) {
        return Option.some<ResolvedSurfaceWorkspace>({
          workspaceId: wsIdOpt.value,
          rootPath: reg.value.rootPath,
          herdrSession: reg.value.herdrSession,
        })
      }
      const discoveredCwd = yield* discoverWorkspaceConfig(options.cwd ?? processCwd())
      if (Option.isSome(discoveredCwd) && discoveredCwd.value.workspaceId === wsIdOpt.value) {
        return Option.some(
          attachRegisteredSession(surfaceConfig, discoveredCwd.value.workspaceId, discoveredCwd.value.rootPath),
        )
      }
    }
    const discoveredPath = yield* discoverWorkspaceConfig(path.resolve(raw))
    if (Option.isSome(discoveredPath)) {
      return Option.some(
        attachRegisteredSession(surfaceConfig, discoveredPath.value.workspaceId, discoveredPath.value.rootPath),
      )
    }
    return yield* Fault.make({
      code: 'WORKSPACE_UNINITIALIZED',
      message: `Workspace "${raw}" is not registered in surface.json and has no .anchor/config.json.`,
    })
  }

  if (options.fromHerdrActive === true) {
    const activeRoot = yield* terminalSurface.resolveActiveWorkspace(surfaceConfig.workspaces)
    if (Option.isSome(activeRoot)) {
      const discovered = yield* discoverWorkspaceConfig(activeRoot.value)
      if (Option.isSome(discovered)) {
        return Option.some(
          attachRegisteredSession(surfaceConfig, discovered.value.workspaceId, discovered.value.rootPath),
        )
      }
    }
  }

  const fromCwd = yield* discoverWorkspaceConfig(options.cwd ?? processCwd())
  if (Option.isSome(fromCwd)) {
    return Option.some(
      attachRegisteredSession(surfaceConfig, fromCwd.value.workspaceId, fromCwd.value.rootPath),
    )
  }

  const entries = Record.toEntries(surfaceConfig.workspaces)
  if (entries.length === 0) {
    return yield* Fault.make({
      code: 'WORKSPACE_UNINITIALIZED',
      message: 'No Anchor workspace found in current directory or surface.json. Run "anchor init <workspaceId>" first.',
    })
  }

  if (entries.length === 1 && entries[0] !== undefined) {
    const [wsId, entry] = entries[0]
    return Option.some<ResolvedSurfaceWorkspace>({
      workspaceId: wsId as WorkspaceId,
      rootPath: entry.rootPath,
      herdrSession: entry.herdrSession,
    })
  }

  if (options.allowPrompt && tty.isTty) {
    const picked = yield* prompt.select(
      '选择要进入的 Anchor 工作区',
      Array.map(entries, ([wsId, entry]) => ({
        title: `${wsId} (${entry.rootPath})`,
        value: {
          workspaceId: wsId as WorkspaceId,
          rootPath: entry.rootPath,
          herdrSession: entry.herdrSession,
        } satisfies ResolvedSurfaceWorkspace,
      })),
    )
    return picked
  }

  const names = Array.join(Array.map(entries, ([wsId]) => wsId), ', ')
  return yield* Fault.make({
    code: 'INVALID_STATE',
    message: `Multiple workspaces registered (${names}); pass -w <workspaceId> or run in an interactive terminal.`,
  })
})

export const runOpenWorkspace = Effect.fn('hosts/cli/surface/runOpenWorkspace')(function* (options: {
  readonly workspaceArg: Option.Option<string>
  readonly presetArg: Option.Option<Id>
  readonly dryRun: boolean
  readonly noAttach: boolean
  readonly cwd?: string | undefined
}) {
  const tty = yield* CliTty
  const terminalSurface = yield* TerminalSurface
  const prompt = yield* CliSurfacePrompt
  const paths = yield* resolveAnchorPaths().pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const surfaceConfig = yield* loadSurfaceConfig(paths.configDir)
  const allPresets = yield* loadConfiguredPresets(paths.configDir)
  const piPresets = filterPiPresets(allPresets)

  const wsOpt = yield* resolveHumanWorkspace({
    surfaceConfig,
    explicitWorkspace: Option.getOrUndefined(options.workspaceArg),
    allowPrompt: !options.dryRun,
    cwd: options.cwd,
  })
  if (Option.isNone(wsOpt))
    return
  const ws = wsOpt.value
  const effectiveHerdr = resolveEffectiveHerdrSession(surfaceConfig, ws.workspaceId)
  const herdrSession = ws.herdrSession ?? effectiveHerdr.session

  let alreadyOnline = false
  if (!options.dryRun) {
    yield* ensureDaemonRunning({
      herdrEnabled: effectiveHerdr.enabled,
    })
    const view = yield* withUdsClient(
      {
        caller: Option.none(),
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.rootPath,
      },
      client => client.rest.view({
        params: { workspaceId: ws.workspaceId },
      }),
    )
    alreadyOnline = view.firstmateLease !== undefined
      && (view.firstmatePresence?.status === 'online' || view.firstmatePresence?.status === 'busy')
  }

  const explicitPreset = Option.getOrUndefined(options.presetArg)
  let selectedPresetId = explicitPreset ?? surfaceConfig.roles?.firstmate
  const piPresetEntries = Record.toEntries(piPresets)

  if (selectedPresetId !== undefined && Option.isNone(Record.get(piPresets, selectedPresetId))) {
    const rawMatch = Record.get(allPresets, selectedPresetId)
    if (Option.isSome(rawMatch)) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Preset "${selectedPresetId}" uses host="${rawMatch.value.host}", but Firstmate requires a Pi preset.`,
      })
    }
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Pi preset "${selectedPresetId}" was not found in ${paths.configDir}/presets.json.`,
    })
  }

  if (
    !alreadyOnline
    && !options.dryRun
    && selectedPresetId === undefined
    && tty.isTty
    && piPresetEntries.length > 0
  ) {
    const picked = yield* prompt.select<Id | undefined>(
      `选择 ${ws.workspaceId} Firstmate 的 Pi 预设`,
      [
        ...Array.map(piPresetEntries, ([id, snap]) => ({
          title: `${id}${snap.model !== undefined
            ? ` (${snap.provider !== undefined
              ? `${snap.provider}/`
              : ''}${snap.model})`
            : ''}`,
          value: id as Id,
        })),
        { title: '默认 Pi（不指定预设）', value: undefined },
      ],
    )
    if (Option.isNone(picked))
      return
    selectedPresetId = picked.value
  }

  const presetSnap = Option.getOrUndefined(resolvePresetOption(piPresets, selectedPresetId))
  const piArgs = buildPiArgsForPreset(presetSnap)

  const outcome = yield* terminalSurface.openOrFocusFirstmate({
    workspaceId: ws.workspaceId,
    workspaceRoot: ws.rootPath,
    piArgs,
    alreadyOnline,
    herdrSession,
    dryRun: options.dryRun,
    noAttach: options.noAttach,
  })

  switch (outcome._tag) {
    case 'Focused':
      yield* Console.log(`focused workspace=${ws.workspaceId} target=${outcome.target}`)
      return
    case 'LaunchedInSurface':
      yield* Console.log(`launched workspace=${ws.workspaceId} target=${outcome.target} attached=${outcome.attached}`)
      return
    case 'LaunchedLocal':
      yield* Console.log(`exited workspace=${ws.workspaceId} code=${outcome.exitCode}`)
      return
    case 'DryRun':
      yield* Console.log(`dry-run workspace=${ws.workspaceId} cmd=${outcome.command}`)
  }
})

export const openCmd = Command.make(
  'open',
  {
    workspace: Argument.String('workspace').pipe(Argument.optional),
    preset: Flag.String('preset').pipe(Flag.withSchema(IdSchema), Flag.optional),
    dryRun: Flag.Boolean('dry-run').pipe(Flag.withDefault(false)),
    noAttach: Flag.Boolean('no-attach').pipe(Flag.withDefault(false)),
  },
  ({ workspace, preset, dryRun, noAttach }) =>
    runOpenWorkspace({
      workspaceArg: workspace,
      presetArg: preset,
      dryRun,
      noAttach,
    }),
)

export const crewCmd = Command.make(
  'crew',
  {
    workspace: Flag.String('workspace').pipe(Flag.withAlias('w'), Flag.optional),
    fromHerdrActive: Flag.Boolean('from-herdr-active').pipe(Flag.withDefault(false)),
    pretty: Flag.Boolean('pretty').pipe(Flag.withDefault(false)),
  },
  ({ workspace, fromHerdrActive, pretty }) =>
    Effect.gen(function* () {
      const tty = yield* CliTty
      const terminalSurface = yield* TerminalSurface
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const surfaceConfig = yield* loadSurfaceConfig(paths.configDir)
      const wsOpt = yield* resolveHumanWorkspace({
        surfaceConfig,
        explicitWorkspace: Option.getOrUndefined(workspace),
        fromHerdrActive,
        allowPrompt: !pretty,
      })
      if (Option.isNone(wsOpt))
        return
      const ws = wsOpt.value
      const effectiveHerdr = resolveEffectiveHerdrSession(surfaceConfig, ws.workspaceId)
      const herdrSession = fromHerdrActive
        ? undefined
        : (ws.herdrSession ?? effectiveHerdr.session)

      yield* ensureDaemonRunning({
        herdrEnabled: effectiveHerdr.enabled,
      })

      if (pretty || !tty.isTty) {
        const view = yield* withUdsClient(
          {
            caller: Option.none(),
            workspaceId: ws.workspaceId,
            workspaceRoot: ws.rootPath,
          },
          client => client.rest.view({
            params: { workspaceId: ws.workspaceId },
          }),
        )
        yield* Console.log(formatPlainCrewText(view))
        return
      }

      yield* withUdsClient(
        {
          caller: Option.none(),
          workspaceId: ws.workspaceId,
          workspaceRoot: ws.rootPath,
        },
        () => Effect.void,
      )

      const tuiMod = yield* Effect.tryPromise({
        try: () => import('../tui/standalone-crew'),
        catch: err =>
          Fault.make({
            code: 'UNAVAILABLE',
            message: `Interactive Crew TUI requires @earendil-works/pi-tui: ${globalThis.String(err)}`,
          }),
      })

      yield* tuiMod.runStandaloneCrewBoard({
        socketPath: paths.socketPath,
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.rootPath,
        herdrSession,
        surface: terminalSurface,
      })
    }),
)

export const homeCmd = Command.make(
  'home',
  {
    workspace: Flag.String('workspace').pipe(Flag.withAlias('w'), Flag.optional),
    fromHerdrActive: Flag.Boolean('from-herdr-active').pipe(Flag.withDefault(false)),
  },
  ({ workspace, fromHerdrActive }) =>
    Effect.gen(function* () {
      const terminalSurface = yield* TerminalSurface
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const surfaceConfig = yield* loadSurfaceConfig(paths.configDir)
      const wsOpt = yield* resolveHumanWorkspace({
        surfaceConfig,
        explicitWorkspace: Option.getOrUndefined(workspace),
        fromHerdrActive,
        allowPrompt: false,
      })
      if (Option.isNone(wsOpt))
        return
      const ws = wsOpt.value
      const effectiveHerdr = resolveEffectiveHerdrSession(surfaceConfig, ws.workspaceId)
      const herdrSession = fromHerdrActive
        ? undefined
        : (ws.herdrSession ?? effectiveHerdr.session)
      const focused = yield* terminalSurface.focusStation({
        workspaceRoot: ws.rootPath,
        displayAgent: 'firstmate',
        herdrSession,
      })
      if (!focused) {
        return yield* Fault.make({
          code: 'UNAVAILABLE',
          message: `No active Firstmate pane found in Herdr for workspace ${ws.workspaceId}. Run "anchor" to start one.`,
        })
      }
      yield* Console.log(`focused firstmate workspace=${ws.workspaceId}`)
    }),
)

const configShowCmd = Command.make('show', {}, () =>
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths().pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
    const config = yield* loadSurfaceConfig(paths.configDir)
    const encoded = yield* encodeSurfacePretty(config).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
    yield* Console.log(encoded)
  }))

const configHerdrCmd = Command.make(
  'herdr',
  {
    enable: Flag.Boolean('enable').pipe(Flag.withDefault(false)),
    disable: Flag.Boolean('disable').pipe(Flag.withDefault(false)),
    session: Flag.String('session').pipe(Flag.withSchema(Text), Flag.optional),
  },
  ({ enable, disable, session }) =>
    Effect.gen(function* () {
      if (enable && disable) {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: 'Cannot pass both --enable and --disable.',
        })
      }
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const current = yield* loadSurfaceConfig(paths.configDir)
      const nextEnabled = enable
        ? true
        : disable
          ? false
          : (current.herdr?.enabled ?? false)
      const nextSession = Option.getOrUndefined(session) ?? current.herdr?.session
      const file = yield* saveSurfaceConfig(paths.configDir, {
        ...current,
        herdr: {
          enabled: nextEnabled,
          ...(nextSession !== undefined
            ? { session: nextSession }
            : {}),
        },
      })
      yield* Console.log(`updated herdr enabled=${nextEnabled} session=${nextSession ?? '(default)'} file=${file}`)
    }),
)

const configRoleCmd = Command.make(
  'role',
  {
    role: Argument.String('role'),
    preset: Argument.String('preset').pipe(Argument.withSchema(IdSchema)),
  },
  ({ role, preset }) =>
    Effect.gen(function* () {
      if (role !== 'firstmate' && role !== 'mate') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Invalid role "${role}"; expected "firstmate" or "mate".`,
        })
      }
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const presets = yield* loadConfiguredPresets(paths.configDir)
      const presetKeys = Record.keys(presets)
      const presetMatch = Record.get(presets, preset)
      if (presetKeys.length > 0 && Option.isNone(presetMatch)) {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Preset "${preset}" is not in presets.json (available: ${Array.join(presetKeys, ', ')}).`,
        })
      }
      if (role === 'firstmate' && Option.isSome(presetMatch) && presetMatch.value.host !== 'Pi') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Role "firstmate" requires a Pi preset, but "${preset}" uses host="${presetMatch.value.host}".`,
        })
      }
      const current = yield* loadSurfaceConfig(paths.configDir)
      const nextRoles = role === 'firstmate'
        ? { ...current.roles, firstmate: preset }
        : { ...current.roles, mate: preset }
      const file = yield* saveSurfaceConfig(paths.configDir, {
        ...current,
        roles: nextRoles,
      })
      yield* Console.log(`updated role=${role} preset=${preset} file=${file}`)
    }),
)

const configWorkspaceAddCmd = Command.make(
  'add',
  {
    workspaceId: Argument.String('workspaceId').pipe(Argument.withSchema(WorkspaceIdSchema)),
    dir: Flag.String('dir').pipe(Flag.optional),
    herdrSession: Flag.String('herdr-session').pipe(Flag.withSchema(Text), Flag.optional),
  },
  ({ workspaceId, dir, herdrSession }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const targetDir = path.resolve(Option.getOrElse(dir, () => processCwd()))
      const realRoot = yield* fs.realPath(targetDir).pipe(Effect.orElseSucceed(() => targetDir))
      const rootPath = yield* decodeText(realRoot).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
      )
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const current = yield* loadSurfaceConfig(paths.configDir)
      const sessionVal = Option.getOrUndefined(herdrSession)
      const nextWorkspaces = Record.set(current.workspaces, workspaceId, {
        rootPath,
        ...(sessionVal !== undefined
          ? { herdrSession: sessionVal }
          : {}),
      })
      const file = yield* saveSurfaceConfig(paths.configDir, {
        ...current,
        workspaces: nextWorkspaces,
      })
      yield* Console.log(`registered workspace=${workspaceId} root=${rootPath} file=${file}`)
    }),
)

const configWorkspaceRemoveCmd = Command.make(
  'remove',
  {
    workspaceId: Argument.String('workspaceId').pipe(Argument.withSchema(WorkspaceIdSchema)),
  },
  ({ workspaceId }) =>
    Effect.gen(function* () {
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const current = yield* loadSurfaceConfig(paths.configDir)
      const nextWorkspaces = Record.remove(current.workspaces, workspaceId)
      const file = yield* saveSurfaceConfig(paths.configDir, {
        ...current,
        workspaces: nextWorkspaces,
      })
      yield* Console.log(`removed workspace=${workspaceId} file=${file}`)
    }),
)

const configWorkspaceListCmd = Command.make('list', {}, () =>
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths().pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
    const current = yield* loadSurfaceConfig(paths.configDir)
    const entries = Record.toEntries(current.workspaces)
    if (entries.length === 0) {
      yield* Console.log('(no workspaces registered)')
      return
    }
    for (const [wsId, entry] of entries) {
      const sess = entry.herdrSession !== undefined
        ? ` herdrSession=${entry.herdrSession}`
        : ''
      yield* Console.log(`${wsId} ${entry.rootPath}${sess}`)
    }
  }))

const configWorkspaceCmd = Command.make('workspace').pipe(
  Command.withSubcommands([
    configWorkspaceAddCmd,
    configWorkspaceRemoveCmd,
    configWorkspaceListCmd,
  ]),
)

export const configCmd = Command.make('config').pipe(
  Command.withSubcommands([
    configShowCmd,
    configHerdrCmd,
    configRoleCmd,
    configWorkspaceCmd,
  ]),
)
