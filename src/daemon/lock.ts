import type { AnchorRuntimePaths } from '@/wire'
import { pid } from 'node:process'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { acquireExclusiveSqliteLock } from '@/storage/store'
import { Fault, Nat } from '@/wire'

const decodeNat = Schema.decodeEffect(Nat)
const activeDaemonLocks = new Set<string>()

export const acquireDaemonLock = Effect.fn('daemon/lock/acquireDaemonLock')(function* (paths: AnchorRuntimePaths) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(paths.runtimeDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to create runtime dir: ${err.message}` })),
  )

  const lockKey = path.resolve(paths.lockPath)
  yield* Effect.acquireRelease(
    Effect.suspend(() => {
      if (activeDaemonLocks.has(lockKey)) {
        return Effect.fail(
          Fault.make({
            code: 'CONFLICT',
            message: `Anchor daemon is already running in this process (${lockKey}).`,
          }),
        )
      }
      activeDaemonLocks.add(lockKey)
      return Effect.succeed(lockKey)
    }),
    key =>
      Effect.sync(() => {
        activeDaemonLocks.delete(key)
      }),
  )

  const currentPid = yield* decodeNat(pid).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* acquireExclusiveSqliteLock(paths.lockPath, currentPid)
  yield* fs.chmod(paths.lockPath, 0o600).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to chmod daemon lock 0600: ${err.message}` })),
  )

  yield* Effect.acquireRelease(
    fs.remove(paths.socketPath, { force: true }).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Failed to clear stale socket ${paths.socketPath}: ${err.message}`,
          }),
      ),
    ),
    () => fs.remove(paths.socketPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
  )
})
