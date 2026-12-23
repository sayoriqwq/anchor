import type { WorkspaceRuntime } from './workspaces'
import type {
  AnchorSseEvent,
  Generation,
  Text,
  TrackId,
  WakeId,
  WakeJob,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema, Stream } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { authorizeEventSubscription } from '@/core/auth'
import { mateStationKey } from '@/core/keys'
import { ALL_REACTIVITY_TOPICS, reactivityKey } from '@/storage/store'
import { claimNextWakeSerialized, withStationLock } from '@/wake/dispatcher'
import { AnchorDaemonApi, CurrentCaller, Fault, Text as TextSchema } from '@/wire'
import { WorkspaceRegistry } from './workspaces'

const decodeText = Schema.decodeEffect(TextSchema)

const drainStationWakes = Effect.fn('daemon/events/drainStationWakes')(function* (
  ws: WorkspaceRuntime,
  sub: {
    readonly trackId: TrackId
    readonly generation: Generation
    readonly sessionFile: Text
  },
  claimedIds: Set<WakeId>,
) {
  const key = mateStationKey(sub.trackId)
  const claimed: Array<WakeJob> = []
  while (true) {
    const next = yield* claimNextWakeSerialized(ws.stationLocks, ws.store, key, {
      expectedGeneration: sub.generation,
      requireActivePiBinding: sub,
      onCommitted: (job) => {
        claimedIds.add(job.wakeId)
      },
    })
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
              const currentAssignment = query.trackId !== undefined
                ? yield* ws.store.getAssignment(query.trackId)
                : Option.none()
              const activeLease = yield* ws.store.getActiveLease()
              const mateSubscription = yield* authorizeEventSubscription(
                caller,
                query,
                currentAssignment,
                activeLease,
              )

              const claimedByThisStream = new Set<WakeId>()

              if (Option.isSome(mateSubscription)) {
                const sub = mateSubscription.value
                const disconnectReason = yield* decodeText('subscriber_disconnected_before_ack').pipe(
                  Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
                )
                yield* Effect.addFinalizer(() =>
                  withStationLock(
                    ws.stationLocks,
                    mateStationKey(sub.trackId),
                    ws.store.markSendingWakeIdsUnknown(
                      [...claimedByThisStream],
                      disconnectReason,
                      sub.generation,
                    ),
                  ).pipe(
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
                  if (Option.isSome(mateSubscription)) {
                    const sub = mateSubscription.value
                    const preAssignment = yield* ws.store.getAssignment(sub.trackId)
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
                  if (Option.isSome(mateSubscription)) {
                    const sub = mateSubscription.value
                    const claimed = yield* drainStationWakes(ws, sub, claimedByThisStream)
                    if (claimed.length > 0) {
                      const postAssignment = yield* ws.store.getAssignment(sub.trackId)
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
