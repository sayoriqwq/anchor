import { execPath, kill, cwd as processCwd } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Console, Effect, FileSystem, Option, Path, Schema, String as Str } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault, NudgePreference, resolveAnchorPaths, Text, WorkspaceId } from '@/wire'
import { EMPTY_SURFACE_CONFIG, initializeWorkspace, loadSurfaceConfig, suggestWorkspaceIdFromDir } from '../surface/config'
import { CliSurfacePrompt, CliTty, withUdsClient } from './common'

const decodeWorkspaceId = Schema.decodeEffect(WorkspaceId)

function runStatus() {
  return withUdsClient({
    caller: Option.none(),
  }, client =>
    Effect.gen(function* () {
      const status = yield* client.rest.status()
      yield* Console.log(`ok version=${status.version} pid=${status.pid} socket=${status.socketPath}`)
    }))
}

function resolveDaemonEntryScript() {
  return fileURLToPath(new URL('./daemon.js', import.meta.url))
}

function buildDaemonEnv(options: {
  readonly herdrEnabled: boolean
  readonly loopbackEnabled: boolean
  readonly loopbackPort?: number | undefined
}): Readonly<Record<string, string | undefined>> {
  return {
    ANCHOR_HERDR: options.herdrEnabled ? '1' : undefined,
    ANCHOR_LOOPBACK: options.loopbackEnabled ? '1' : undefined,
    ANCHOR_LOOPBACK_PORT: options.loopbackEnabled && options.loopbackPort !== undefined
      ? `${options.loopbackPort}`
      : undefined,
  }
}

const prepareDaemonLaunch = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const daemonScript = resolveDaemonEntryScript()
  const exists = yield* fs.exists(daemonScript).pipe(Effect.orElseSucceed(() => false))
  if (!exists) {
    return yield* Fault.make({
      code: 'UNAVAILABLE',
      message: `Daemon entrypoint not found at ${daemonScript}; run pnpm build first.`,
    })
  }
  const paths = yield* resolveAnchorPaths().pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* fs.makeDirectory(paths.runtimeDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  return { daemonScript, paths }
})

export interface EnsureDaemonOptions {
  readonly herdrEnabled?: boolean | undefined
  readonly loopbackEnabled?: boolean | undefined
  readonly loopbackPort?: number | undefined
}

export const ensureDaemonRunning = Effect.fn('hosts/cli/daemon/ensureDaemonRunning')(function* (
  options?: EnsureDaemonOptions,
) {
  const existing = yield* withUdsClient({
    caller: Option.none(),
  }, client => client.rest.status()).pipe(
    Effect.option,
  )
  if (Option.isSome(existing))
    return { started: false, status: existing.value }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { daemonScript, paths } = yield* prepareDaemonLaunch()
  const surface = yield* loadSurfaceConfig(paths.configDir).pipe(
    Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
  )
  const herdrEnabled = options?.herdrEnabled ?? (surface.herdr?.enabled === true)
  const loopbackEnabled = options?.loopbackEnabled ?? (surface.loopback?.enabled === true)
  const loopbackPort = options?.loopbackPort ?? surface.loopback?.port

  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(execPath, [daemonScript], {
          detached: true,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          env: buildDaemonEnv({
            herdrEnabled,
            loopbackEnabled,
            loopbackPort,
          }),
          extendEnv: true,
        }),
      )
      yield* handle.unref.pipe(Effect.as(undefined))
    }),
  ).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  for (let i = 0; i < 60; i++) {
    const statusOpt = yield* withUdsClient({
      caller: Option.none(),
    }, client => client.rest.status()).pipe(
      Effect.option,
    )
    if (Option.isSome(statusOpt))
      return { started: true, status: statusOpt.value }
    yield* Effect.sleep('50 millis')
  }

  return yield* Fault.make({
    code: 'UNAVAILABLE',
    message: `Timed out waiting for Anchor daemon at ${paths.socketPath}.`,
  })
})

const daemonStatusCmd = Command.make('status', {}, runStatus)

const daemonStartCmd = Command.make(
  'start',
  {
    foreground: Flag.Boolean('foreground').pipe(Flag.withDefault(false)),
  },
  ({ foreground }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const surface = yield* loadSurfaceConfig(paths.configDir).pipe(
        Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
      )
      const herdrEnabled = surface.herdr?.enabled === true
      const loopbackEnabled = surface.loopback?.enabled === true
      const loopbackPort = surface.loopback?.port

      if (foreground) {
        const { daemonScript } = yield* prepareDaemonLaunch()
        const code = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(execPath, [daemonScript], {
                stdin: 'inherit',
                stdout: 'inherit',
                stderr: 'inherit',
                env: buildDaemonEnv({
                  herdrEnabled,
                  loopbackEnabled,
                  loopbackPort,
                }),
                extendEnv: true,
              }),
            )
            return yield* handle.exitCode
          }),
        ).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        if (Number(code) !== 0) {
          return yield* Fault.make({
            code: 'INTERNAL',
            message: `Daemon exited with code ${Number(code)}.`,
          })
        }
        return
      }

      const res = yield* ensureDaemonRunning({
        herdrEnabled,
        loopbackEnabled,
        loopbackPort,
      })
      yield* Console.log(
        `${res.started ? 'started' : 'already running'} version=${res.status.version} pid=${res.status.pid} socket=${res.status.socketPath}`,
      )
    }),
)

function isProcessAlive(targetPid: number): boolean {
  try {
    kill(targetPid, 0)
    return true
  }
  catch (err) {
    const code = (err as { readonly code?: string } | undefined)?.code
    return code === 'EPERM'
  }
}

const daemonStopCmd = Command.make('stop', {}, () =>
  Effect.gen(function* () {
    const statusOpt = yield* withUdsClient({
      caller: Option.none(),
    }, client => client.rest.status()).pipe(
      Effect.option,
    )
    if (Option.isNone(statusOpt)) {
      yield* Console.log('daemon is not running')
      return
    }
    const targetPid = statusOpt.value.pid
    yield* Effect.try({
      try: () => kill(targetPid, 'SIGTERM'),
      catch: err => Fault.make({ code: 'INTERNAL', message: `Failed to stop pid ${targetPid}: ${String(err)}` }),
    })
    for (let i = 0; i < 60; i++) {
      if (!isProcessAlive(targetPid)) {
        yield* Console.log(`stopped pid=${targetPid}`)
        return
      }
      yield* Effect.sleep('50 millis')
    }
    yield* Console.log(`sent SIGTERM to pid=${targetPid}`)
  }))

export const statusCmd = Command.make('status', {}, runStatus)

export const daemonCmd = Command.make('daemon').pipe(
  Command.withSubcommands([daemonStatusCmd, daemonStartCmd, daemonStopCmd]),
)

export const initCmd = Command.make(
  'init',
  {
    workspaceId: Argument.String('workspaceId').pipe(Argument.withSchema(WorkspaceId), Argument.optional),
    dir: Flag.String('dir').pipe(Flag.optional),
    nudge: Flag.Literals('nudge', ['on', 'urgent-only', 'off']).pipe(
      Flag.withSchema(NudgePreference),
      Flag.withDefault('on' as const),
    ),
    herdrSession: Flag.String('herdr-session').pipe(Flag.withSchema(Text), Flag.optional),
    noHerdr: Flag.Boolean('no-herdr').pipe(Flag.withDefault(false)),
    force: Flag.Boolean('force').pipe(Flag.withDefault(false)),
  },
  ({ workspaceId, dir, nudge, herdrSession, noHerdr, force }) =>
    Effect.gen(function* () {
      const tty = yield* CliTty
      const prompt = yield* CliSurfacePrompt
      const path = yield* Path.Path
      const targetDir = path.resolve(Option.getOrElse(dir, () => processCwd()))
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const currentSurface = yield* loadSurfaceConfig(paths.configDir)

      let resolvedId: WorkspaceId
      let askedInteractively = false
      if (Option.isSome(workspaceId)) {
        resolvedId = workspaceId.value
      }
      else {
        const suggested = suggestWorkspaceIdFromDir(targetDir)
        if (tty.isTty && prompt.text !== undefined) {
          askedInteractively = true
          const inputOpt = yield* prompt.text(`工作区名称（目录：${targetDir}）`, suggested)
          if (Option.isNone(inputOpt))
            return
          const rawId = Str.trim(inputOpt.value) || suggested
          resolvedId = yield* decodeWorkspaceId(rawId).pipe(
            Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
          )
        }
        else {
          resolvedId = yield* decodeWorkspaceId(suggested).pipe(
            Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
          )
        }
      }

      let resolvedSession = Option.getOrUndefined(herdrSession)
      if (
        resolvedSession === undefined
        && !noHerdr
        && currentSurface.herdr?.enabled === true
        && askedInteractively
        && prompt.text !== undefined
      ) {
        const sessOpt = yield* prompt.text('Herdr session 名称', resolvedId)
        if (Option.isNone(sessOpt))
          return
        resolvedSession = Str.trim(sessOpt.value) || resolvedId
      }

      const initialized = yield* initializeWorkspace({
        workspaceId: resolvedId,
        targetDir,
        configDir: paths.configDir,
        nudgePreference: nudge,
        herdrSession: resolvedSession,
        noHerdr,
        force,
      })
      const sessionSuffix = initialized.herdrSession !== undefined
        ? ` herdrSession=${initialized.herdrSession}`
        : ''
      yield* Console.log(`initialized workspace=${initialized.workspaceId}${sessionSuffix} config=${initialized.configPath}`)
    }),
)
