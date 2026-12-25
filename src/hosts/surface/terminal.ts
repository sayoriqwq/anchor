import type { Duration } from 'effect'
import type { SurfaceWorkspaceEntry } from './config'
import type { HerdrSnapshot } from './herdr-snapshot'
import type { WorkspaceId } from '@/wire'
import { cwd as processCwd } from 'node:process'
import { Array, Config, Context, Effect, FileSystem, Option, Path, Predicate, Record, Stream, String } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault } from '@/wire'
import { discoverWorkspaceConfig } from './config'
import {
  buildFirstmatePaneCommand,
  decodeHerdrIdEnvelope,
  decodeHerdrProcessInfo,
  findClaimableIdlePaneInSnapshot,
  findCurrentInPlaceFirstmatePane,
  findLiveFirstmateTabInSnapshot,
  isIdleShellProcessInfo,
  matchStationTabInSnapshot,
  parseHerdrPluginContextJson,
  parseHerdrSnapshotJson,
  pathWithinRoot,
} from './herdr-snapshot'

export {
  buildFirstmatePaneCommand,
  findClaimableIdlePaneInSnapshot,
  findCurrentInPlaceFirstmatePane,
  findLiveFirstmateTabInSnapshot,
  isIdleShellProcessInfo,
  matchStationTabInSnapshot,
  parseHerdrPluginContextJson,
  parseHerdrSnapshotJson,
} from './herdr-snapshot'

export interface OpenFirstmateSpec {
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot: string
  readonly piArgs: ReadonlyArray<string>
  readonly alreadyOnline: boolean
  readonly explicitSessionFile?: string | undefined
  readonly herdrSession?: string | undefined
  readonly dryRun?: boolean | undefined
  readonly noAttach?: boolean | undefined
}

export type OpenFirstmateOutcome
  = | { readonly _tag: 'Focused', readonly target: string }
    | { readonly _tag: 'LaunchedInSurface', readonly target: string, readonly attached: boolean }
    | { readonly _tag: 'LaunchedLocal', readonly exitCode: number }
    | { readonly _tag: 'DryRun', readonly command: string }

export interface FocusStationTarget {
  readonly workspaceRoot: string
  readonly displayAgent: string
  readonly herdrTabId?: string | undefined
  readonly herdrSession?: string | undefined
}

export interface TerminalSurfaceShape {
  readonly enabled: boolean
  readonly resolveActiveWorkspace: (
    registeredWorkspaces?: Readonly<Record<string, SurfaceWorkspaceEntry>>,
  ) => Effect.Effect<Option.Option<string>, Fault>
  readonly openOrFocusFirstmate: (spec: OpenFirstmateSpec) => Effect.Effect<OpenFirstmateOutcome, Fault>
  readonly focusStation: (target: FocusStationTarget) => Effect.Effect<boolean>
  readonly reportAgentLabel: (paneId: string, displayAgent: string) => Effect.Effect<boolean>
  readonly clearAgentLabel: (paneId: string) => Effect.Effect<boolean>
  readonly notify: (title: string, body: string, urgent: boolean) => Effect.Effect<boolean>
}

export class TerminalSurface extends Context.Service<TerminalSurface, TerminalSurfaceShape>()(
  'anchor/hosts/surface/terminal/TerminalSurface',
) {}

const runLocalInteractivePi = Effect.fn('hosts/surface/terminal/runLocalInteractivePi')(function* (
  spec: Pick<OpenFirstmateSpec, 'workspaceId' | 'workspaceRoot' | 'piArgs'>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const code = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make('pi', [...spec.piArgs], {
          cwd: spec.workspaceRoot,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
          env: {
            ANCHOR_WORKSPACE: spec.workspaceId,
            ANCHOR_ROLE: 'firstmate',
          },
          extendEnv: true,
        }),
      )
      return yield* handle.exitCode
    }),
  ).pipe(
    Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `Failed to launch local pi: ${err.message}` })),
  )
  return {
    _tag: 'LaunchedLocal' as const,
    exitCode: Number(code),
  }
})

export function makeNullTerminalSurface(
  spawner: Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>,
): TerminalSurfaceShape {
  return TerminalSurface.of({
    enabled: false,
    resolveActiveWorkspace: () => Effect.succeedNone,
    openOrFocusFirstmate: spec =>
      spec.dryRun === true
        ? Effect.succeed({
            _tag: 'DryRun',
            command: Array.join(['pi', ...spec.piArgs], ' '),
          })
        : runLocalInteractivePi(spec).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
    focusStation: () => Effect.succeed(false),
    reportAgentLabel: () => Effect.succeed(false),
    clearAgentLabel: () => Effect.succeed(false),
    notify: () => Effect.succeed(false),
  })
}

export interface HerdrTerminalSurfaceOptions {
  readonly enabled: boolean
  readonly session?: string | undefined
  readonly herdrBin?: string | undefined
}

const DETACHED_SERVER_STRIPPED_ENV: Readonly<Record<string, string | undefined>> = {
  HERDR_ENV: undefined,
  HERDR_SOCKET_PATH: undefined,
  HERDR_CLIENT_SOCKET_PATH: undefined,
  HERDR_SESSION: undefined,
  HERDR_WORKSPACE_ID: undefined,
  HERDR_WORKSPACE: undefined,
  HERDR_TAB_ID: undefined,
  HERDR_PANE_ID: undefined,
  HERDR_ACTIVE_PANE_ID: undefined,
  HERDR_FOCUSED_PANE_ID: undefined,
  HERDR_PLUGIN_ID: undefined,
  HERDR_PLUGIN_ENTRYPOINT_ID: undefined,
  HERDR_PLUGIN_CONTEXT_JSON: undefined,
}

export const makeHerdrTerminalSurface = Effect.fn('hosts/surface/terminal/makeHerdrTerminalSurface')(function* (
  options: HerdrTerminalSurfaceOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!options.enabled)
    return makeNullTerminalSurface(spawner)

  const herdrBin = options.herdrBin ?? 'herdr'
  const defaultSession = options.session

  const runHerdr = Effect.fn('hosts/surface/terminal/runHerdr')(function* (
    args: ReadonlyArray<string>,
    cwd?: string | undefined,
    sessionOverride?: string | undefined,
    timeout: Duration.Input = '8 seconds',
  ) {
    const callerSocketOpt = yield* Config.option(Config.String('HERDR_SOCKET_PATH')).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    const insideHerdrWithSocket = Option.isSome(callerSocketOpt) && String.trim(callerSocketOpt.value).length > 0
    const activeSession = sessionOverride !== undefined
      ? sessionOverride
      : insideHerdrWithSocket
        ? undefined
        : defaultSession
    const fullArgs = activeSession !== undefined
      ? ['--session', activeSession, ...args]
      : [...args]
    const envOverrides: Record<string, string | undefined> = activeSession !== undefined
      ? { HERDR_SOCKET_PATH: undefined }
      : {}
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(herdrBin, fullArgs, {
            ...(cwd !== undefined
              ? { cwd }
              : {}),
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            env: envOverrides,
            extendEnv: true,
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: 'unbounded' },
        )
        return {
          exitCode: Number(exitCode),
          stdout,
          stderr,
        }
      }),
    ).pipe(
      Effect.timeoutOption(timeout),
      Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `herdr failed: ${err.message}` })),
      Effect.flatMap(opt =>
        Effect.fromOption(opt).pipe(
          Effect.mapError(() => Fault.make({ code: 'UNAVAILABLE', message: `herdr timed out (${Array.join(fullArgs, ' ')})` })),
        ),
      ),
    )
  })

  const fetchSnapshot = (sessionOverride?: string | undefined) =>
    runHerdr(['api', 'snapshot'], undefined, sessionOverride).pipe(
      Effect.map(res => res.exitCode === 0
        ? parseHerdrSnapshotJson(res.stdout)
        : Option.none<HerdrSnapshot>()),
      Effect.orElseSucceed(() => Option.none<HerdrSnapshot>()),
    )

  const ensureSessionRunning = Effect.fnUntraced(function* (
    cwd: string,
    sessionOverride?: string | undefined,
  ) {
    const activeSession = sessionOverride ?? defaultSession
    const snap = yield* fetchSnapshot(activeSession)
    if (Option.isSome(snap))
      return
    const serverArgs = activeSession !== undefined
      ? ['--session', activeSession, 'server']
      : ['server']
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(herdrBin, serverArgs, {
            cwd,
            detached: true,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
            env: DETACHED_SERVER_STRIPPED_ENV,
            extendEnv: true,
          }),
        )
        yield* handle.unref.pipe(Effect.as(undefined))
      }),
    ).pipe(
      Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `Failed to start herdr server: ${err.message}` })),
    )
    for (let i = 0; i < 40; i++) {
      const probe = yield* fetchSnapshot(activeSession)
      if (Option.isSome(probe))
        return
      yield* Effect.sleep('60 millis')
    }
    return yield* Fault.make({
      code: 'UNAVAILABLE',
      message: `Herdr session ${activeSession ?? 'default'} did not become ready.`,
    })
  })

  const attachIfOutside = Effect.fnUntraced(function* (
    cwd: string,
    sessionOverride?: string | undefined,
  ) {
    const activeSession = sessionOverride ?? defaultSession
    const insideEnv = yield* Config.option(Config.String('HERDR_ENV')).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    const sockEnv = yield* Config.option(Config.String('HERDR_SOCKET_PATH')).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    if (
      (Option.isSome(insideEnv) && String.trim(insideEnv.value) === '1')
      || (Option.isSome(sockEnv) && String.trim(sockEnv.value).length > 0)
    ) {
      return false
    }
    const attachArgs = activeSession !== undefined
      ? ['session', 'attach', activeSession]
      : []
    const code = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(herdrBin, attachArgs, {
            cwd,
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
            env: { HERDR_SOCKET_PATH: undefined },
            extendEnv: true,
          }),
        )
        return yield* handle.exitCode
      }),
    ).pipe(
      Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `herdr attach failed: ${err.message}` })),
    )
    if (Number(code) !== 0 && Number(code) !== 130) {
      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: `herdr attach exited with code ${Number(code)}.`,
      })
    }
    return true
  })

  const focusStation = Effect.fnUntraced(function* (target: FocusStationTarget) {
    const snapOpt = yield* fetchSnapshot(target.herdrSession)
    if (Option.isNone(snapOpt))
      return false
    const tabOpt = matchStationTabInSnapshot(snapOpt.value, target)
    if (Option.isNone(tabOpt))
      return false
    const res = yield* runHerdr(['tab', 'focus', tabOpt.value], undefined, target.herdrSession).pipe(
      Effect.orElseSucceed(() => ({ exitCode: 1, stdout: '', stderr: '' })),
    )
    return res.exitCode === 0
  })

  const reportAgentLabel = (paneId: string, displayAgent: string): Effect.Effect<boolean> =>
    runHerdr([
      'pane',
      'report-metadata',
      paneId,
      '--source',
      'anchor',
      '--display-agent',
      displayAgent,
    ]).pipe(
      Effect.map(res => res.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )

  const clearAgentLabel = (paneId: string): Effect.Effect<boolean> =>
    runHerdr([
      'pane',
      'report-metadata',
      paneId,
      '--source',
      'anchor',
      '--clear-display-agent',
    ]).pipe(
      Effect.map(res => res.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )

  const notify = (title: string, body: string, urgent: boolean): Effect.Effect<boolean> =>
    runHerdr([
      'notification',
      'show',
      '--body',
      body,
      '--sound',
      urgent ? 'request' : 'done',
      title,
    ]).pipe(
      Effect.map(res => res.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )

  const matchRegisteredOrDiscover = Effect.fnUntraced(function* (
    dir: string,
    registeredWorkspaces?: Readonly<Record<string, SurfaceWorkspaceEntry>>,
  ) {
    const discovered = yield* discoverWorkspaceConfig(dir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => Option.none()),
    )
    if (Option.isSome(discovered))
      return Option.some(discovered.value.rootPath)
    if (registeredWorkspaces !== undefined) {
      const entries = Record.values(registeredWorkspaces)
      let best: string | undefined
      for (const entry of entries) {
        if (pathWithinRoot(dir, entry.rootPath)) {
          if (best === undefined || entry.rootPath.length > best.length)
            best = entry.rootPath
        }
      }
      if (best !== undefined)
        return Option.some(best)
    }
    return Option.none<string>()
  })

  const resolveActiveWorkspace = (
    registeredWorkspaces?: Readonly<Record<string, SurfaceWorkspaceEntry>>,
  ): Effect.Effect<Option.Option<string>, Fault> =>
    Effect.gen(function* () {
      let contextPaneId: string | undefined
      const pluginCtxRaw = yield* Config.option(Config.String('HERDR_PLUGIN_CONTEXT_JSON')).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      )
      if (Option.isSome(pluginCtxRaw) && String.trim(pluginCtxRaw.value).length > 0) {
        const parsedCtx = parseHerdrPluginContextJson(pluginCtxRaw.value)
        if (Option.isSome(parsedCtx)) {
          if (Predicate.isString(parsedCtx.value.focused_pane_id) && String.trim(parsedCtx.value.focused_pane_id).length > 0)
            contextPaneId = String.trim(parsedCtx.value.focused_pane_id)
          for (const dir of [parsedCtx.value.focused_pane_cwd, parsedCtx.value.workspace_cwd]) {
            if (!Predicate.isString(dir) || String.trim(dir).length === 0)
              continue
            const found = yield* matchRegisteredOrDiscover(String.trim(dir), registeredWorkspaces)
            if (Option.isSome(found))
              return found
          }
        }
      }

      const directEnvKeys = ['HERDR_ACTIVE_PANE_CWD', 'HERDR_FOCUSED_PANE_CWD', 'HERDR_WORKSPACE_CWD']
      for (const key of directEnvKeys) {
        const val = yield* Config.option(Config.String(key)).pipe(
          Effect.orElseSucceed(() => Option.none<string>()),
        )
        if (Option.isSome(val) && String.trim(val.value).length > 0) {
          const found = yield* matchRegisteredOrDiscover(String.trim(val.value), registeredWorkspaces)
          if (Option.isSome(found))
            return found
        }
      }

      let paneId = contextPaneId
      if (paneId === undefined) {
        for (const envKey of ['HERDR_FOCUSED_PANE_ID', 'HERDR_ACTIVE_PANE_ID', 'HERDR_PANE_ID']) {
          const opt = yield* Config.option(Config.String(envKey)).pipe(
            Effect.orElseSucceed(() => Option.none<string>()),
          )
          if (Option.isSome(opt) && String.trim(opt.value).length > 0) {
            paneId = String.trim(opt.value)
            break
          }
        }
      }

      const snapOpt = yield* fetchSnapshot()
      if (Option.isNone(snapOpt))
        return Option.none<string>()
      const effectivePaneId = paneId ?? (
        Predicate.isString(snapOpt.value.focused_pane_id) && String.trim(snapOpt.value.focused_pane_id).length > 0
          ? String.trim(snapOpt.value.focused_pane_id)
          : undefined
      )
      if (effectivePaneId === undefined)
        return Option.none<string>()

      const pane = Array.findFirst(snapOpt.value.panes, p => p.pane_id === effectivePaneId)
      if (Option.isNone(pane))
        return Option.none<string>()
      for (const dir of [pane.value.foreground_cwd, pane.value.cwd]) {
        if (!Predicate.isString(dir) || String.trim(dir).length === 0)
          continue
        const found = yield* matchRegisteredOrDiscover(String.trim(dir), registeredWorkspaces)
        if (Option.isSome(found))
          return found
      }
      return Option.none<string>()
    })

  const verifyIdleShell = Effect.fnUntraced(function* (
    paneId: string,
    sessionOverride?: string | undefined,
  ) {
    const res = yield* runHerdr([
      'pane',
      'process-info',
      '--pane',
      paneId,
    ], undefined, sessionOverride).pipe(
      Effect.orElseSucceed(() => ({ exitCode: 1, stdout: '', stderr: '' })),
    )
    if (res.exitCode !== 0)
      return false
    const parsed = decodeHerdrProcessInfo(res.stdout)
    const info = Option.isSome(parsed)
      ? parsed.value.result?.process_info
      : undefined
    return info !== undefined && isIdleShellProcessInfo(info)
  })

  const waitUntilIdleShell = Effect.fnUntraced(function* (
    paneId: string,
    sessionOverride?: string | undefined,
  ) {
    for (let i = 0; i < 20; i++) {
      const idle = yield* verifyIdleShell(paneId, sessionOverride)
      if (idle)
        return true
      yield* Effect.sleep('100 millis')
    }
    return false
  })

  const openOrFocusFirstmate = Effect.fnUntraced(function* (spec: OpenFirstmateSpec) {
    const activeSession = spec.herdrSession ?? defaultSession
    const piCmd = Array.join(['pi', ...spec.piArgs], ' ')
    if (spec.dryRun === true) {
      return {
        _tag: 'DryRun' as const,
        command: `herdr${activeSession !== undefined
          ? ` --session ${activeSession}`
          : ''} [firstmate] ${piCmd}`,
      }
    }

    yield* ensureSessionRunning(spec.workspaceRoot, activeSession)

    const snapOpt = yield* fetchSnapshot(activeSession)

    if (Option.isSome(snapOpt) && spec.explicitSessionFile === undefined) {
      const liveTabOpt = findLiveFirstmateTabInSnapshot(snapOpt.value, {
        workspaceRoot: spec.workspaceRoot,
      })
      if (Option.isSome(liveTabOpt)) {
        const focusRes = yield* runHerdr(['tab', 'focus', liveTabOpt.value], undefined, activeSession).pipe(
          Effect.orElseSucceed(() => ({ exitCode: 1, stdout: '', stderr: '' })),
        )
        if (focusRes.exitCode === 0) {
          if (spec.noAttach !== true)
            yield* attachIfOutside(spec.workspaceRoot, activeSession)
          return { _tag: 'Focused' as const, target: `firstmate (${spec.workspaceId})` }
        }
      }
    }

    if (spec.alreadyOnline && spec.explicitSessionFile === undefined) {
      const focused = yield* focusStation({
        workspaceRoot: spec.workspaceRoot,
        displayAgent: 'firstmate',
        herdrSession: activeSession,
      })
      if (focused) {
        if (spec.noAttach !== true)
          yield* attachIfOutside(spec.workspaceRoot, activeSession)
        return { _tag: 'Focused' as const, target: `firstmate (${spec.workspaceId})` }
      }
    }

    if (Option.isSome(snapOpt) && spec.noAttach !== true) {
      const currentPaneOpt = yield* Config.option(Config.String('HERDR_PANE_ID')).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      )
      const currentSessionOpt = yield* Config.option(Config.String('HERDR_SESSION')).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      )
      const currentPaneId = Option.isSome(currentPaneOpt) && String.trim(currentPaneOpt.value).length > 0
        ? String.trim(currentPaneOpt.value)
        : undefined
      const currentSession = Option.isSome(currentSessionOpt) && String.trim(currentSessionOpt.value).length > 0
        ? String.trim(currentSessionOpt.value)
        : undefined
      const sameSession = currentSession === undefined || activeSession === undefined || currentSession === activeSession
      const realCwd = yield* fs.realPath(processCwd()).pipe(Effect.orElseSucceed(() => processCwd()))
      const realRoot = yield* fs.realPath(spec.workspaceRoot).pipe(Effect.orElseSucceed(() => spec.workspaceRoot))
      if (currentPaneId !== undefined && sameSession && pathWithinRoot(realCwd, realRoot)) {
        const inPlace = findCurrentInPlaceFirstmatePane(snapOpt.value, {
          currentPaneId,
          workspaceRoot: spec.workspaceRoot,
          workspaceLabel: 'firstmate',
        })
        if (Option.isSome(inPlace)) {
          if (inPlace.value.kind === 'default_first_window') {
            yield* runHerdr([
              'workspace',
              'rename',
              inPlace.value.workspaceId,
              'firstmate',
            ], undefined, activeSession).pipe(
              Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
            )
          }
          yield* runHerdr([
            'tab',
            'rename',
            inPlace.value.tabId,
            'firstmate',
          ], undefined, activeSession).pipe(
            Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
          )
          return yield* runLocalInteractivePi(spec).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
        }
      }
    }

    let paneId: string | undefined
    let claimedInPlace = false

    if (Option.isSome(snapOpt)) {
      const candidate = findClaimableIdlePaneInSnapshot(snapOpt.value, {
        workspaceRoot: spec.workspaceRoot,
        workspaceLabel: 'firstmate',
      })
      if (Option.isSome(candidate)) {
        const isIdle = yield* verifyIdleShell(candidate.value.paneId, activeSession)
        if (isIdle) {
          claimedInPlace = true
          paneId = candidate.value.paneId
          if (candidate.value.kind === 'default_first_window') {
            yield* runHerdr([
              'workspace',
              'rename',
              candidate.value.workspaceId,
              'firstmate',
            ], undefined, activeSession).pipe(
              Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
            )
          }
          yield* runHerdr([
            'tab',
            'rename',
            candidate.value.tabId,
            'firstmate',
          ], undefined, activeSession).pipe(
            Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
          )
          yield* runHerdr(['tab', 'focus', candidate.value.tabId], undefined, activeSession).pipe(
            Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
          )
        }
      }
    }

    if (!claimedInPlace) {
      const existingWs = Option.isSome(snapOpt)
        ? Array.findFirst(snapOpt.value.workspaces, w => w.label === 'firstmate')
        : Option.none()

      if (Option.isNone(existingWs)) {
        const createdWs = yield* runHerdr([
          'workspace',
          'create',
          '--cwd',
          spec.workspaceRoot,
          '--label',
          'firstmate',
          '--focus',
        ], undefined, activeSession)
        if (createdWs.exitCode !== 0) {
          return yield* Fault.make({
            code: 'UNAVAILABLE',
            message: `herdr workspace create failed: ${String.trim(createdWs.stderr || createdWs.stdout)}`,
          })
        }
        const parsed = decodeHerdrIdEnvelope(createdWs.stdout)
        paneId = Option.isSome(parsed)
          ? parsed.value.result?.root_pane?.pane_id ?? parsed.value.result?.pane?.pane_id
          : undefined
        const createdTabId = Option.isSome(parsed)
          ? parsed.value.result?.tab?.tab_id
          : undefined
        if (createdTabId !== undefined) {
          yield* runHerdr([
            'tab',
            'rename',
            createdTabId,
            'firstmate',
          ], undefined, activeSession).pipe(
            Effect.orElseSucceed(() => ({ exitCode: 0, stdout: '', stderr: '' })),
          )
        }
      }
      else {
        const createdTab = yield* runHerdr([
          'tab',
          'create',
          '--workspace',
          existingWs.value.workspace_id,
          '--cwd',
          spec.workspaceRoot,
          '--label',
          'firstmate',
          '--focus',
        ], undefined, activeSession)
        if (createdTab.exitCode !== 0) {
          return yield* Fault.make({
            code: 'UNAVAILABLE',
            message: `herdr tab create failed: ${String.trim(createdTab.stderr || createdTab.stdout)}`,
          })
        }
        const parsed = decodeHerdrIdEnvelope(createdTab.stdout)
        paneId = Option.isSome(parsed)
          ? parsed.value.result?.pane?.pane_id ?? parsed.value.result?.root_pane?.pane_id
          : undefined
      }
    }

    if (paneId === undefined) {
      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: 'herdr did not return a pane_id after creating the firstmate pane.',
      })
    }

    if (!claimedInPlace)
      yield* waitUntilIdleShell(paneId, activeSession)

    const paneCmd = buildFirstmatePaneCommand(spec.workspaceId, spec.piArgs)
    const started = yield* runHerdr(['pane', 'run', paneId, paneCmd], spec.workspaceRoot, activeSession)
    if (started.exitCode !== 0) {
      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: `herdr pane run failed: ${String.trim(started.stderr || started.stdout)}`,
      })
    }

    const attached = spec.noAttach === true
      ? false
      : yield* attachIfOutside(spec.workspaceRoot, activeSession)
    return {
      _tag: 'LaunchedInSurface' as const,
      target: paneId,
      attached,
    }
  })

  return TerminalSurface.of({
    enabled: true,
    resolveActiveWorkspace,
    openOrFocusFirstmate,
    focusStation,
    reportAgentLabel,
    clearAgentLabel,
    notify,
  })
})
