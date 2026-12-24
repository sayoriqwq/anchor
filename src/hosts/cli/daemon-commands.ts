import { execPath, kill, cwd as processCwd } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Console, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault, NudgePreference, resolveAnchorPaths, WorkspaceConfig, WorkspaceId } from '@/wire'
import { withUdsClient } from './common'

const encodeWorkspaceConfig = Schema.encodeEffect(Schema.fromJsonString(WorkspaceConfig))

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

const daemonStatusCmd = Command.make('status', {}, runStatus)

const daemonStartCmd = Command.make(
  'start',
  {
    foreground: Flag.Boolean('foreground').pipe(Flag.withDefault(false)),
  },
  ({ foreground }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const daemonScript = resolveDaemonEntryScript()
      const exists = yield* fs.exists(daemonScript).pipe(Effect.orElseSucceed(() => false))
      if (!exists) {
        return yield* Fault.make({
          code: 'UNAVAILABLE',
          message: `Daemon entrypoint not found at ${daemonScript}; run pnpm build first.`,
        })
      }

      const existing = yield* withUdsClient({
        caller: Option.none(),
      }, client => client.rest.status()).pipe(
        Effect.option,
      )
      if (Option.isSome(existing)) {
        yield* Console.log(
          `already running version=${existing.value.version} pid=${existing.value.pid} socket=${existing.value.socketPath}`,
        )
        return
      }

      if (foreground) {
        const code = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(execPath, [daemonScript], {
                stdin: 'inherit',
                stdout: 'inherit',
                stderr: 'inherit',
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

      const paths = yield* resolveAnchorPaths()
      yield* fs.makeDirectory(paths.runtimeDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(execPath, [daemonScript], {
              detached: true,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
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
        if (Option.isSome(statusOpt)) {
          yield* Console.log(
            `started version=${statusOpt.value.version} pid=${statusOpt.value.pid} socket=${statusOpt.value.socketPath}`,
          )
          return
        }
        yield* Effect.sleep('50 millis')
      }

      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: `Timed out waiting for Anchor daemon at ${paths.socketPath}.`,
      })
    }),
)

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
    for (let i = 0; i < 40; i++) {
      const checkOpt = yield* withUdsClient({
        caller: Option.none(),
      }, client => client.rest.status()).pipe(
        Effect.option,
      )
      if (Option.isNone(checkOpt)) {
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
    force: Flag.Boolean('force').pipe(Flag.withDefault(false)),
  },
  ({ workspaceId, dir, nudge, force }) =>
    Effect.gen(function* () {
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
      yield* fs.makeDirectory(anchorDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      const encoded = yield* encodeWorkspaceConfig({ workspaceId, nudgePreference: nudge }).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      yield* fs.writeFileString(configPath, `${encoded}\n`).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      yield* fs.chmod(configPath, 0o600).pipe(Effect.orElseSucceed(() => undefined))
      yield* Console.log(`initialized workspace=${workspaceId} config=${configPath}`)
    }),
)
