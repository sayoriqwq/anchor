import type { WorkspaceRuntime } from './workspaces'
import type { EventSubscriptionMode } from '@/core/auth'
import type { AnchorSseEvent, WakeId, WakeJob, WorkspaceId } from '@/wire'
import { Array, Effect, Option, Schema, Stream } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { authorizeEventSubscription } from '@/core/auth'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { ALL_REACTIVITY_TOPICS, reactivityKey } from '@/storage/store'
import { claimNextWakeSerialized, withStationLock } from '@/wake/dispatcher'
import { AnchorDaemonApi, CurrentCaller, Fault, Text as TextSchema } from '@/wire'
import { WorkspaceRegistry } from './workspaces'

const decodeText = Schema.decodeEffect(TextSchema)

const drainStationWakes = Effect.fn('daemon/events/drainStationWakes')(function* (
  ws: WorkspaceRuntime,
  mode: Exclude<EventSubscriptionMode, { readonly _tag: 'Observer' }>,
  claimedIds: Set<WakeId>,
) {
  const key = mode._tag === 'MateWake'
    ? mateStationKey(mode.mateId)
    : firstmateStationKey()
  const claimed: Array<WakeJob> = []
  while (true) {
    const next = yield* claimNextWakeSerialized(
      ws.stationLocks,
      ws.store,
      key,
      mode._tag === 'MateWake'
        ? {
            expectedGeneration: mode.generation,
            requireActivePiBinding: mode,
            onCommitted: (job) => {
              claimedIds.add(job.wakeId)
            },
          }
        : {
            expectedGeneration: mode.leaseGen,
            requireActiveFirstmateLease: mode.leaseGen,
            onCommitted: (job) => {
              claimedIds.add(job.wakeId)
            },
          },
    )
    if (Option.isNone(next))
      break
    claimed.push(next.value)
  }
  return claimed
})

export const EventsHandlersLive = HttpApiBuilder.group(
  AnchorDaemonApi,
  'events',
  Effect.fn(function* (handlers) {
    const registry = yield* WorkspaceRegistry
    const reactivity = yield* Reactivity.Reactivity

    return handlers.handleAll({
      subscribe: ({ params, query }) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller
          const workspaceId: WorkspaceId = params.workspaceId

          // Guardrail 1: borrow workspace from RcMap strictly INSIDE Stream.unwrap
          // so the RcMap lease stays alive for the exact SSE stream lifetime.
          const stream = Stream.unwrap(
            Effect.gen(function* () {
              const ws = yield* registry.borrowWorkspace(workspaceId)
              const currentAssignment = query.mateId !== undefined
                ? yield* ws.store.getAssignment(query.mateId)
                : Option.none()
              const activeLease = yield* ws.store.getActiveLease()
              const mode = yield* authorizeEventSubscription(
                caller,
                query,
                currentAssignment,
                activeLease,
              )

              const claimedByThisStream = new Set<WakeId>()

              if (mode._tag !== 'Observer') {
                const disconnectReason = yield* decodeText('subscriber_disconnected_before_ack').pipe(
                  Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
                )
                const key = mode._tag === 'MateWake'
                  ? mateStationKey(mode.mateId)
                  : firstmateStationKey()
                const expectedGen = mode._tag === 'MateWake'
                  ? mode.generation
                  : mode.leaseGen
                yield* ws.presence.markConnected(key)
                yield* Effect.addFinalizer(() =>
                  ws.presence.markDisconnected(key).pipe(
                    Effect.andThen(
                      withStationLock(
                        ws.stationLocks,
                        key,
                        ws.store.markSendingWakeIdsUnknown(
                          [...claimedByThisStream],
                          disconnectReason,
                          expectedGen,
                        ),
                      ),
                    ),
                    Effect.provideService(Reactivity.Reactivity, reactivity),
                    Effect.tapError(err => Effect.logWarning(`SSE disconnect recovery failed: ${err.message}`)),
                    Effect.orElseSucceed(() => 0),
                  ),
                )
              }

              const watchedKeys = Array.map(ALL_REACTIVITY_TOPICS, topic =>
                reactivityKey(workspaceId, topic))
              let isFirst = true

              const eventsStream = Reactivity.stream(
                Effect.gen(function* () {
                  if (mode._tag !== 'Observer') {
                    const preAssignment = mode._tag === 'MateWake'
                      ? yield* ws.store.getAssignment(mode.mateId)
                      : Option.none()
                    const preLease = yield* ws.store.getActiveLease()
                    yield* authorizeEventSubscription(caller, query, preAssignment, preLease)
                  }

                  const revision = yield* ws.store.getRevision()
                  const out: Array<AnchorSseEvent> = []
                  if (isFirst) {
                    isFirst = false
                    out.push({ _tag: 'Connected', workspaceId, revision })
                  }
                  else {
                    out.push({
                      _tag: 'Invalidated',
                      workspaceId,
                      keys: Array.map(ALL_REACTIVITY_TOPICS, t => t),
                      revision,
                    })
                  }
                  if (mode._tag !== 'Observer') {
                    const claimed = yield* drainStationWakes(ws, mode, claimedByThisStream)
                    if (claimed.length > 0) {
                      const postAssignment = mode._tag === 'MateWake'
                        ? yield* ws.store.getAssignment(mode.mateId)
                        : Option.none()
                      const postLease = yield* ws.store.getActiveLease()
                      yield* authorizeEventSubscription(caller, query, postAssignment, postLease)
                    }
                    for (const job of claimed)
                      out.push({ _tag: 'WakeDispatch', workspaceId, job })
                  }
                  return out
                }),
                watchedKeys,
              ).pipe(
                Stream.provideService(Reactivity.Reactivity, reactivity),
                Stream.flatMap(Stream.fromIterable),
              )

              return eventsStream
            }),
          )

          return stream
        }),
    })
  }),
)
