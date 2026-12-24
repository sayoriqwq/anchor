import type { WorkspaceRuntime } from './workspaces'
import type { EventSubscriptionMode } from '@/core/auth'
import type { NudgeCandidate } from '@/wake/nudge'
import type { AnchorSseEvent, InboxItem, Nat, WakeId, WakeJob, WorkspaceId } from '@/wire'
import { Array, Effect, Option, Queue, Schema, Stream } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { authorizeEventSubscription } from '@/core/auth'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { deriveInbox } from '@/core/projections'
import { ALL_REACTIVITY_TOPICS, reactivityKey } from '@/storage/store'
import { claimNextWakeSerialized, withStationLock } from '@/wake/dispatcher'
import { coalesceNudgeStream } from '@/wake/nudge'
import { AnchorDaemonApi, CurrentCaller, Fault, Nat as NatSchema, Text as TextSchema } from '@/wire'
import { WorkspaceRegistry } from './workspaces'

const decodeText = Schema.decodeEffect(TextSchema)
const decodeNatOption = Schema.decodeUnknownOption(NatSchema)

function toNat(value: number): Nat {
  const opt = decodeNatOption(Math.max(0, Math.floor(value)))
  return Option.isSome(opt)
    ? opt.value
    : (0 as Nat)
}

function inboxItemToNudgeCandidate(
  item: InboxItem,
  askVersionById: ReadonlyMap<string, number>,
  deliverUpdatedAtById: ReadonlyMap<string, number>,
): NudgeCandidate {
  switch (item._tag) {
    case 'AskWaitingUser': {
      const v = askVersionById.get(item.askId) ?? 1
      return { id: `ask:${item.askId}:v${v}`, urgent: false, summary: `Ask ${item.askId}: ${item.question}` }
    }
    case 'DeliverWaitingUser': {
      const ts = deliverUpdatedAtById.get(item.deliverId) ?? 0
      return { id: `deliver:${item.deliverId}:${ts}`, urgent: false, summary: `Deliver ${item.deliverId} ready for acceptance` }
    }
    case 'WakeNeedsRelay':
      return { id: `relay:${item.wakeId}`, urgent: true, summary: `NeedsRelay ${item.wakeId}: ${item.reason}` }
    case 'WakeUnknownCheck':
      return { id: `unknown:${item.wakeId}`, urgent: true, summary: `UnknownCheck ${item.wakeId}: ${item.reason}` }
    case 'NoticeUnacked':
      return { id: `notice:${item.noticeId}`, urgent: true, summary: `Notice [${item.kind}]: ${item.summary}` }
  }
}

const loadInboxCandidates = Effect.fn('daemon/events/loadInboxCandidates')(function* (ws: WorkspaceRuntime) {
  return yield* ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const asks = yield* ws.store.listAsks()
      const delivers = yield* ws.store.listDelivers()
      const allWakes = yield* ws.store.listAllWakes()
      const notices = yield* ws.store.listNotices()
      const askVersionById = new Map(Array.map(asks, a => [a.askId, a.version] as const))
      const deliverUpdatedAtById = new Map(Array.map(delivers, d => [d.deliverId, d.updatedAt] as const))
      return Array.map(deriveInbox({
        asks,
        delivers,
        wakes: allWakes,
        notices,
      }), item => inboxItemToNudgeCandidate(item, askVersionById, deliverUpdatedAtById))
    }),
  )
})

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
                yield* reactivity.invalidate([
                  reactivityKey(workspaceId, 'presence'),
                ])
                yield* Effect.addFinalizer(() =>
                  ws.presence.markDisconnected(key).pipe(
                    Effect.andThen(reactivity.invalidate([
                      reactivityKey(workspaceId, 'presence'),
                    ])),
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

              let nudgeQueue: Queue.Queue<NudgeCandidate> | undefined
              let nudgeStream: Stream.Stream<AnchorSseEvent> | undefined
              if (mode._tag === 'FirstmateWake' && ws.nudgePreference !== 'off') {
                const baselineCandidates = yield* loadInboxCandidates(ws)
                const baselineIds = new Set(Array.map(baselineCandidates, c => c.id))
                nudgeQueue = yield* Queue.unbounded<NudgeCandidate>()
                const q = nudgeQueue
                yield* Effect.addFinalizer(() => Queue.shutdown(q).pipe(Effect.as(undefined)))
                nudgeStream = coalesceNudgeStream(Stream.fromQueue(q), {
                  preference: ws.nudgePreference,
                  baselineIds,
                  window: '500 millis',
                }).pipe(
                  Stream.map((batch): AnchorSseEvent => ({
                    _tag: 'NudgeBatch',
                    workspaceId,
                    ids: [...batch.ids],
                    urgent: batch.urgent,
                    count: toNat(batch.count),
                    headline: batch.headline,
                  })),
                )
              }

              const eventsStream = Reactivity.stream(
                Effect.gen(function* () {
                  if (mode._tag !== 'Observer') {
                    const preAssignment = mode._tag === 'MateWake'
                      ? yield* ws.store.getAssignment(mode.mateId)
                      : Option.none()
                    const preLease = yield* ws.store.getActiveLease()
                    yield* authorizeEventSubscription(caller, query, preAssignment, preLease)

                    if (claimedByThisStream.size > 0) {
                      const liveWakes = mode._tag === 'MateWake'
                        ? yield* ws.store.listWakesByMate(mode.mateId)
                        : yield* ws.store.listFirstmateWakes()
                      const liveSendingIds = new Set(
                        Array.map(
                          Array.filter(liveWakes, w => w.status._tag === 'Sending'),
                          w => w.wakeId,
                        ),
                      )
                      for (const id of [...claimedByThisStream]) {
                        if (!liveSendingIds.has(id))
                          claimedByThisStream.delete(id)
                      }
                    }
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
                    if (nudgeQueue !== undefined) {
                      const candidates = yield* loadInboxCandidates(ws)
                      for (const candidate of candidates)
                        yield* Queue.offer(nudgeQueue, candidate)
                    }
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

              return nudgeStream !== undefined
                ? Stream.merge(eventsStream, nudgeStream, { haltStrategy: 'left' })
                : eventsStream
            }),
          )

          return stream
        }),
    })
  }),
)
