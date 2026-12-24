import type { WorkspaceStore } from '@/storage/store'
import type { StationLockMap } from '@/wake/dispatcher'
import type { DeliveryPort } from '@/wake/ports'
import type { HostBinding, MateId, WakeJob, WakeStatus } from '@/wire'
import { Effect, Option, Schema, Stream, String } from 'effect'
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

function extractOutboundBinding(assignment: import('@/wire').Assignment): Option.Option<HostBinding> {
  if (assignment.state._tag === 'Unbound')
    return Option.none()
  const binding = assignment.state._tag === 'Managed'
    ? assignment.state.handle.binding
    : assignment.state.binding
  // Online Pi consumes wakes via Seam 1 SSE; outbound worker handles CodexApp, AntigravityApp, AgyCli.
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

  return yield* withStationLock(
    stationLocks,
    key,
    Effect.gen(function* () {
      const assignOpt = yield* store.getAssignment(mateId)
      if (Option.isNone(assignOpt))
        return false
      const bindingOpt = extractOutboundBinding(assignOpt.value)
      if (Option.isNone(bindingOpt))
        return false
      const binding = bindingOpt.value
      const generation = assignOpt.value.generation

      let claimedJob: WakeJob | undefined
      const claimedOpt = yield* store.claimNextQueuedWake(key, {
        expectedGeneration: generation,
        onCommitted: (job) => {
          claimedJob = job
        },
      })
      if (Option.isNone(claimedOpt))
        return false
      const job = claimedOpt.value

      let settled = false
      const markInterrupted = Effect.suspend(() =>
        settled || claimedJob === undefined
          ? Effect.void
          : store
              .markSendingWakeIdsUnknown(
                [claimedJob.wakeId],
                safeText('outbound_delivery_interrupted', 'outbound_delivery_interrupted'),
                generation,
              )
              .pipe(Effect.orElseSucceed(() => 0), Effect.as(undefined)),
      )

      const outcome = yield* deliverWithBoundedRetry(deliveryPort, binding, job).pipe(
        Effect.catch(retryErr =>
          Effect.succeed({
            _tag: 'Relay' as const,
            reason: `Delivery retries exhausted before enqueue: ${retryErr.reason}`,
          }),
        ),
        Effect.onInterrupt(() => markInterrupted),
      )

      yield* store.withWriteTx(
        Effect.gen(function* () {
          if (outcome._tag === 'Delivered') {
            yield* store.deleteWake(job.wakeId)
            yield* store.appendAudit({
              verb: 'wake.delivered',
              mateId,
              caller: Option.none(),
              payload: { wakeId: job.wakeId, host: binding._tag },
            })
            yield* store.invalidate(['wakes', 'audit'])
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
            yield* store.transitionWakeStatus(job.wakeId, 'Sending', nextStatus, generation)
            yield* store.invalidate(['wakes'])
          }
          else {
            const nextStatus: WakeStatus = {
              _tag: 'NeedsRelay',
              reason: safeText(outcome.reason, 'manual_relay_required'),
            }
            yield* store.transitionWakeStatus(job.wakeId, 'Sending', nextStatus, generation)
            yield* store.invalidate(['wakes'])
          }
          yield* store.afterCommit(
            Effect.sync(() => {
              settled = true
            }),
          )
        }),
      )
      return true
    }),
  )
})

const drainAllOutboundWakes = Effect.fn('daemon/outbound/drainAllOutboundWakes')(function* (input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
}) {
  const assignments = yield* input.store.listAssignments()
  for (const assignment of assignments) {
    if (Option.isNone(extractOutboundBinding(assignment)))
      continue
    let keepGoing = true
    while (keepGoing) {
      keepGoing = yield* deliverSingleOutboundWake({
        store: input.store,
        stationLocks: input.stationLocks,
        deliveryPort: input.deliveryPort,
        mateId: assignment.mateId,
      })
    }
  }
})

export function forkOutboundWakeWorker(input: {
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly deliveryPort: DeliveryPort
  readonly reactivity: Effect.Success<typeof Reactivity.Reactivity>
}) {
  const wakesKey = reactivityKey(input.store.workspaceId, 'wakes')
  const stream = Reactivity.stream(
    drainAllOutboundWakes({
      store: input.store,
      stationLocks: input.stationLocks,
      deliveryPort: input.deliveryPort,
    }).pipe(
      Effect.provideService(Reactivity.Reactivity, input.reactivity),
      Effect.tapError(err => Effect.logWarning(`Outbound wake worker error: ${err.message}`)),
      Effect.orElseSucceed(() => undefined),
    ),
    [wakesKey],
  ).pipe(Stream.provideService(Reactivity.Reactivity, input.reactivity))

  return stream.pipe(Stream.runDrain, Effect.forkScoped)
}
