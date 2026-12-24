import type { WorkspaceStore } from '@/storage/store'
import type { StationLockMap } from '@/wake/dispatcher'
import type { DeliveryPort } from '@/wake/ports'
import type { Assignment, HostBinding, MateId, WakeStatus } from '@/wire'
import { Array, Effect, Option, Schema, Stream, String } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { mateStationKey } from '@/core/keys'
import { reactivityKey } from '@/storage/store'
import { withStationLock } from '@/wake/dispatcher'
import { deliverWithBoundedRetry } from '@/wake/ports'
import { Text } from '@/wire'

const decodeTextOption = Schema.decodeUnknownOption(Text)

function safeText(raw: string, fallback: string): Text {
  const trimmed = String.trim(raw)
  const candidate = trimmed.length > 0
    ? String.slice(0, 4_000)(trimmed)
    : fallback
  const opt = decodeTextOption(candidate)
  if (Option.isSome(opt))
    return opt.value
  const fb = decodeTextOption(fallback)
  return Option.getOrThrow(fb)
}

function extractOutboundBinding(assignment: Assignment): Option.Option<HostBinding> {
  if (assignment.state._tag === 'Unbound')
    return Option.none()
  const binding = assignment.state._tag === 'Managed'
    ? assignment.state.handle.binding
    : assignment.state.binding
  if (binding._tag === 'Pi')
    return Option.none()
  return Option.some(binding)
}

const deliverSingleOutboundWake = Effect.fn('daemon/outbound/deliverSingleOutboundWake')(function* (input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
  readonly mateId: MateId
}) {
  const { store, stationLocks, deliveryPort, mateId } = input
  const key = mateStationKey(mateId)

  return yield* Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const claimedInfo = yield* withStationLock(
        stationLocks,
        key,
        Effect.gen(function* () {
          const assignOpt = yield* store.getAssignment(mateId)
          if (Option.isNone(assignOpt))
            return Option.none()
          const bindingOpt = extractOutboundBinding(assignOpt.value)
          if (Option.isNone(bindingOpt))
            return Option.none()
          const generation = assignOpt.value.generation
          const claimedOpt = yield* store.claimNextQueuedWake(key, {
            expectedGeneration: generation,
          })
          if (Option.isNone(claimedOpt))
            return Option.none()
          return Option.some({
            binding: bindingOpt.value,
            generation,
            job: claimedOpt.value,
          })
        }),
      )

      if (Option.isNone(claimedInfo))
        return false

      const { binding, generation, job } = claimedInfo.value

      const markInterrupted = withStationLock(
        stationLocks,
        key,
        store
          .markSendingWakeIdsUnknown(
            [job.wakeId],
            safeText('outbound_delivery_interrupted', 'outbound_delivery_interrupted'),
            generation,
          )
          .pipe(Effect.orElseSucceed(() => 0), Effect.as(undefined)),
      )

      const outcome = yield* restore(
        deliverWithBoundedRetry(deliveryPort, binding, job).pipe(
          Effect.catch(retryErr =>
            Effect.succeed({
              _tag: 'Relay' as const,
              reason: `Delivery retries exhausted before enqueue: ${retryErr.reason}`,
            }),
          ),
        ),
      ).pipe(Effect.onInterrupt(() => markInterrupted))

      yield* withStationLock(
        stationLocks,
        key,
        store.withWriteTx(
          Effect.gen(function* () {
            if (outcome._tag === 'Delivered') {
              const deleted = yield* store.deleteSendingWake(job.wakeId, generation)
              if (deleted) {
                yield* store.appendAudit({
                  verb: 'wake.delivered',
                  mateId,
                  caller: Option.none(),
                  payload: { wakeId: job.wakeId, host: binding._tag },
                })
                yield* store.invalidate(['wakes', 'audit'])
              }
            }
            else if (outcome._tag === 'Unknown') {
              const nextStatus: WakeStatus = {
                _tag: 'UnknownCheck',
                reason: safeText(outcome.reason, 'unknown_delivery_outcome'),
                ...(outcome.queueId !== undefined
                  ? {
                      queueId: safeText(outcome.queueId, 'unknown-queue-id'),
                    }
                  : {}),
              }
              const changed = yield* store.transitionWakeStatus(job.wakeId, 'Sending', nextStatus, generation)
              if (changed)
                yield* store.invalidate(['wakes'])
            }
            else {
              const nextStatus: WakeStatus = {
                _tag: 'NeedsRelay',
                reason: safeText(outcome.reason, 'manual_relay_required'),
              }
              const changed = yield* store.transitionWakeStatus(job.wakeId, 'Sending', nextStatus, generation)
              if (changed)
                yield* store.invalidate(['wakes'])
            }
          }),
        ),
      )
      return true
    }),
  )
})

const drainMateOutboundWakes = Effect.fn('daemon/outbound/drainMateOutboundWakes')(function* (input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
  readonly mateId: MateId
  readonly inFlightMates: Set<MateId>
}) {
  if (input.inFlightMates.has(input.mateId))
    return
  input.inFlightMates.add(input.mateId)
  yield* Effect.ensuring(
    Effect.gen(function* () {
      let keepGoing = true
      while (keepGoing) {
        keepGoing = yield* deliverSingleOutboundWake({
          store: input.store,
          stationLocks: input.stationLocks,
          deliveryPort: input.deliveryPort,
          mateId: input.mateId,
        })
      }
    }),
    Effect.sync(() => {
      input.inFlightMates.delete(input.mateId)
    }),
  )
})

const drainAllOutboundWakes = Effect.fn('daemon/outbound/drainAllOutboundWakes')(function* (input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
  readonly inFlightMates: Set<MateId>
}) {
  const assignments = yield* input.store.listAssignments()
  const outboundMates = Array.map(
    Array.filter(assignments, a => Option.isSome(extractOutboundBinding(a))),
    a => a.mateId,
  )

  yield* Effect.forEach(
    outboundMates,
    mateId =>
      drainMateOutboundWakes({
        store: input.store,
        stationLocks: input.stationLocks,
        deliveryPort: input.deliveryPort,
        mateId,
        inFlightMates: input.inFlightMates,
      }).pipe(
        Effect.tapError(err => Effect.logWarning(`Outbound wake error for mate ${mateId}: ${err.message}`)),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 'unbounded' },
  )
})

export function forkOutboundWakeWorker(input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
  readonly reactivity: Effect.Success<typeof Reactivity.Reactivity>
}) {
  const wakesKey = reactivityKey(input.store.workspaceId, 'wakes')
  const inFlightMates = new Set<MateId>()
  const stream = Reactivity.stream(
    drainAllOutboundWakes({
      store: input.store,
      stationLocks: input.stationLocks,
      deliveryPort: input.deliveryPort,
      inFlightMates,
    }).pipe(
      Effect.provideService(Reactivity.Reactivity, input.reactivity),
      Effect.tapError(err => Effect.logWarning(`Outbound wake worker error: ${err.message}`)),
      Effect.orElseSucceed(() => undefined),
    ),
    [wakesKey],
  ).pipe(Stream.provideService(Reactivity.Reactivity, input.reactivity))

  return stream.pipe(Stream.runDrain, Effect.forkScoped)
}
