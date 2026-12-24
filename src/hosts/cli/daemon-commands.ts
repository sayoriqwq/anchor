import { execPath, kill, cwd as processCwd } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Console, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault, NudgePreference, resolveAnchorPaths, Text, WorkspaceConfig, WorkspaceId } from '@/wire'
import { EMPTY_SURFACE_CONFIG, loadSurfaceConfig, saveSurfaceConfig } from '../surface/config'
import { withUdsClient } from './common'

const encodeWorkspaceConfig = Schema.encodeEffect(Schema.fromJsonString(WorkspaceConfig))
const decodeText = Schema.decodeEffect(Text)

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

function buildDaemonEnv(herdrEnabled: boolean): Readonly<Record<string, string | undefined>> {
  return {
    ANCHOR_HERDR: herdrEnabled ? '1' : undefined,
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

  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(execPath, [daemonScript], {
          detached: true,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          env: buildDaemonEnv(options?.herdrEnabled === true),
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

      if (foreground) {
        const { daemonScript } = yield* prepareDaemonLaunch()
        const code = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(execPath, [daemonScript], {
                stdin: 'inherit',
                stdout: 'inherit',
                stderr: 'inherit',
                env: buildDaemonEnv(herdrEnabled),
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

      const res = yield* ensureDaemonRunning({ herdrEnabled })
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
    workspaceId: Argument.String('workspaceId').pipe(Argument.withSchema(WorkspaceId)),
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
      const sessionVal = Option.getOrUndefined(herdrSession)
      if (noHerdr && sessionVal !== undefined) {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: 'Cannot pass both --no-herdr and --herdr-session.',
        })
      }

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const targetRoot = path.resolve(Option.getOrElse(dir, () => processCwd()))
      const anchorDir = path.join(targetRoot, '.anchor')
      const configPath = path.join(anchorDir, 'config.json')
      const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))
      if (exists && !force) {
        return yield* Fault.make({
          code: 'CONFLICT',
          message: `${configPath} already exists (pass --force to overwrite).`,
        })
      }

      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const currentSurface = yield* loadSurfaceConfig(paths.configDir)
      const encoded = yield* encodeWorkspaceConfig({ workspaceId, nudgePreference: nudge }).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )

      yield* fs.makeDirectory(anchorDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      yield* fs.writeFileString(configPath, `${encoded}\n`).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      yield* fs.chmod(configPath, 0o600).pipe(Effect.orElseSucceed(() => undefined))

      const realRoot = yield* fs.realPath(targetRoot).pipe(Effect.orElseSucceed(() => targetRoot))
      const rootText = yield* decodeText(realRoot).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
      )
      const nextWorkspaces = Record.set(currentSurface.workspaces, workspaceId, {
        rootPath: rootText,
        ...(sessionVal !== undefined
          ? { herdrSession: sessionVal }
          : {}),
      })
      const nextHerdr = noHerdr
        ? {
            enabled: false,
            ...(currentSurface.herdr?.session !== undefined
              ? { session: currentSurface.herdr.session }
              : {}),
          }
        : currentSurface.herdr
      yield* saveSurfaceConfig(paths.configDir, {
        ...(nextHerdr !== undefined
          ? { herdr: nextHerdr }
          : {}),
        ...(currentSurface.roles !== undefined
          ? { roles: currentSurface.roles }
          : {}),
        workspaces: nextWorkspaces,
      })
      yield* Console.log(`initialized workspace=${workspaceId} config=${configPath}`)
    }),
)
