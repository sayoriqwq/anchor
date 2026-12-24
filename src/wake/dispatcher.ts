import type { Option } from 'effect'
import type { StationKey } from '@/core/keys'
import type { Fault, Generation, MateId, Text, WakeJob } from '@/wire'
import { Effect, RcMap, Semaphore } from 'effect'

export type StationLockMap = RcMap.RcMap<StationKey, Semaphore.Semaphore>

export const makeStationLockMap = Effect.fn('wake/dispatcher/makeStationLockMap')(function* () {
  return yield* RcMap.make({
    lookup: (_stationKey: StationKey) => Semaphore.make(1),
    idleTimeToLive: '5 minutes',
  })
})

export function withStationLock<A, E, R>(
  locks: StationLockMap,
  key: StationKey,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.scoped(
    Effect.gen(function* () {
      const sem = yield* RcMap.get(locks, key)
      return yield* sem.withPermit(effect)
    }),
  )
}

export interface ClaimWakeOptions {
  readonly expectedGeneration?: Generation | undefined
  readonly requireActivePiBinding?: {
    readonly mateId: MateId
    readonly generation: Generation
    readonly sessionFile: Text
  } | undefined
  readonly requireActiveFirstmateLease?: Generation | undefined
  readonly onCommitted?: ((job: WakeJob) => void) | undefined
}

export interface WakeClaimPort<R = never> {
  readonly claimNextQueuedWake: (
    stationKey: StationKey,
    options?: ClaimWakeOptions | undefined,
  ) => Effect.Effect<Option.Option<WakeJob>, Fault, R>
}

export function claimNextWakeSerialized<R>(
  locks: StationLockMap,
  queue: WakeClaimPort<R>,
  key: StationKey,
  options?: ClaimWakeOptions | undefined,
): Effect.Effect<Option.Option<WakeJob>, Fault, R> {
  return withStationLock(locks, key, queue.claimNextQueuedWake(key, options))
}
