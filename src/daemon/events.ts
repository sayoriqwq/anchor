import type { WorkspaceRuntime } from './workspaces'
import type { EventSubscriptionMode } from '@/core/auth'
import type { NudgeCandidate } from '@/wake/nudge'
import type {
  AnchorSseEvent,
  GlobalSseEvent,
  GlobalWorkspaceRevision,
  InboxItem,
  Nat,
  Text,
  WakeId,
  WakeJob,
  WorkspaceId,
} from '@/wire'
import { pid } from 'node:process'
import { Array, Effect, Option, Queue, Schema, Stream } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { authorizeEventSubscription } from '@/core/auth'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { deriveInbox } from '@/core/projections'
import {
  ALL_REACTIVITY_TOPICS,
  GLOBAL_OVERVIEW_REACTIVITY_KEY,
  GLOBAL_WORKSPACES_REACTIVITY_KEY,
  reactivityKey,
} from '@/storage/store'
import { claimNextWakeSerialized, withStationLock } from '@/wake/dispatcher'
import { coalesceNudgeStream } from '@/wake/nudge'
import { AnchorDaemonApi, CurrentCaller, Fault, Nat as NatSchema, Text as TextSchema } from '@/wire'
import { NudgeArbiter } from './nudge-arbiter'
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

interface GlobalNudgeEnvelope {
  readonly workspaceId: WorkspaceId
  readonly candidate: NudgeCandidate
}

function coalesceGlobalNudgeStream(
  input: Stream.Stream<GlobalNudgeEnvelope>,
): Stream.Stream<Extract<GlobalSseEvent, { readonly _tag: 'NudgeBatch' }>> {
  return input.pipe(
    Stream.groupedWithin(32, '500 millis'),
    Stream.filter(chunk => chunk.length > 0),
    Stream.flatMap((chunk) => {
      const grouped = new Map<WorkspaceId, Array<NudgeCandidate>>()
      for (const item of chunk) {
        const list = grouped.get(item.workspaceId) ?? []
        list.push(item.candidate)
        grouped.set(item.workspaceId, list)
      }
      const batches: Array<Extract<GlobalSseEvent, { readonly _tag: 'NudgeBatch' }>> = []
      for (const [workspaceId, items] of grouped) {
        const first = items[0]
        if (first === undefined)
          continue
        batches.push({
          _tag: 'NudgeBatch',
          workspaceId,
          ids: Array.map(items, i => i.id),
          urgent: Array.some(items, i => i.urgent),
          count: toNat(items.length),
          headline: items.length === 1
            ? first.summary
            : `${first.summary} (+${items.length - 1} more)`,
        })
      }
      return Stream.fromIterable(batches)
    }),
  )
}

export const EventsHandlersLive = HttpApiBuilder.group(
  AnchorDaemonApi,
  'events',
  Effect.fn(function* (handlers) {
    const registry = yield* WorkspaceRegistry
    const reactivity = yield* Reactivity.Reactivity
    const nudgeArbiter = yield* NudgeArbiter

    return handlers.handleAll({
      subscribeGlobal: ({ query }) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller
          const isDesktop = query.role === 'desktop'
          if (isDesktop && (Option.isNone(caller) || caller.value._tag !== 'Board')) {
            return yield* Fault.make({
              code: 'FORBIDDEN',
              message: 'Global desktop SSE requires Board caller.',
            })
          }

          return Stream.unwrap(
            Effect.gen(function* () {
              if (isDesktop)
                yield* nudgeArbiter.acquireDesktopPresenter

              const knownWorkspaces = new Map<WorkspaceId, Text>()
              const lastRevisions = new Map<WorkspaceId, number>()
              const lastPresenceVersions = new Map<WorkspaceId, number>()
              const seenNudgeIdsByWorkspace = new Map<WorkspaceId, Set<string>>()

              let nudgeQueue: Queue.Queue<GlobalNudgeEnvelope> | undefined
              let nudgeStream: Stream.Stream<GlobalSseEvent> | undefined
              if (isDesktop) {
                nudgeQueue = yield* Queue.unbounded<GlobalNudgeEnvelope>()
                const q = nudgeQueue
                yield* Effect.addFinalizer(() => Queue.shutdown(q).pipe(Effect.as(undefined)))
                nudgeStream = coalesceGlobalNudgeStream(Stream.fromQueue(q))
              }

              const inspectWorkspace = (workspaceId: WorkspaceId, prevRev: number | undefined) =>
                Effect.scoped(
                  Effect.gen(function* () {
                    const ws = yield* registry.borrowWorkspace(workspaceId)
                    const revision = yield* ws.store.getRevision()
                    const presenceVersion = yield* ws.presence.version
                    const shouldLoadInbox = isDesktop
                      && ws.nudgePreference !== 'off'
                      && (prevRev === undefined || revision !== prevRev)
                    const candidates = shouldLoadInbox
                      ? yield* loadInboxCandidates(ws)
                      : undefined
                    return {
                      revision,
                      presenceVersion,
                      nudgePreference: ws.nudgePreference,
                      candidates,
                    } as const
                  }),
                ).pipe(Effect.option)

              let isFirst = true
              const watchedKeys = [
                GLOBAL_WORKSPACES_REACTIVITY_KEY,
                GLOBAL_OVERVIEW_REACTIVITY_KEY,
              ]

              const eventsStream = Reactivity.stream(
                Effect.gen(function* () {
                  const registered = yield* registry.listWorkspaces
                  const out: Array<GlobalSseEvent> = []

                  if (isFirst) {
                    isFirst = false
                    const wsRevisions: Array<GlobalWorkspaceRevision> = []
                    for (const entry of registered) {
                      knownWorkspaces.set(entry.workspaceId, entry.rootPath)
                      const snapOpt = yield* inspectWorkspace(entry.workspaceId, undefined)
                      if (Option.isSome(snapOpt)) {
                        const snap = snapOpt.value
                        lastRevisions.set(entry.workspaceId, snap.revision)
                        lastPresenceVersions.set(entry.workspaceId, snap.presenceVersion)
                        wsRevisions.push({
                          workspaceId: entry.workspaceId,
                          revision: snap.revision,
                        })
                        if (isDesktop && snap.candidates !== undefined) {
                          const liveIds = new Set(Array.map(snap.candidates, c => c.id))
                          seenNudgeIdsByWorkspace.set(entry.workspaceId, liveIds)
                          yield* nudgeArbiter.recordDesktopHandled(entry.workspaceId, liveIds)
                        }
                      }
                    }
                    out.push({
                      _tag: 'Connected',
                      daemonPid: toNat(pid),
                      workspaces: wsRevisions,
                    })
                    return out
                  }

                  for (const entry of registered) {
                    const prevRoot = knownWorkspaces.get(entry.workspaceId)
                    const isNewlyRegistered = prevRoot === undefined || prevRoot !== entry.rootPath
                    if (isNewlyRegistered) {
                      knownWorkspaces.set(entry.workspaceId, entry.rootPath)
                      out.push({
                        _tag: 'WorkspaceRegistered',
                        workspaceId: entry.workspaceId,
                        rootPath: entry.rootPath,
                      })
                    }

                    const loaded = isNewlyRegistered || (yield* registry.isWorkspaceLoaded(entry.workspaceId))
                    if (!loaded)
                      continue

                    const prevRev = lastRevisions.get(entry.workspaceId)
                    const snapOpt = yield* inspectWorkspace(entry.workspaceId, prevRev)
                    if (Option.isNone(snapOpt))
                      continue
                    const snap = snapOpt.value
                    const prevPresence = lastPresenceVersions.get(entry.workspaceId)

                    if (prevRev === undefined) {
                      lastRevisions.set(entry.workspaceId, snap.revision)
                      lastPresenceVersions.set(entry.workspaceId, snap.presenceVersion)
                      if (isDesktop && snap.candidates !== undefined) {
                        const liveIds = new Set(Array.map(snap.candidates, c => c.id))
                        seenNudgeIdsByWorkspace.set(entry.workspaceId, liveIds)
                        yield* nudgeArbiter.recordDesktopHandled(entry.workspaceId, liveIds)
                      }
                      continue
                    }

                    if (snap.revision !== prevRev) {
                      lastRevisions.set(entry.workspaceId, snap.revision)
                      lastPresenceVersions.set(entry.workspaceId, snap.presenceVersion)
                      out.push({
                        _tag: 'WorkspaceInvalidated',
                        workspaceId: entry.workspaceId,
                        revision: snap.revision,
                        reason: 'store',
                      })
                      if (nudgeQueue !== undefined && snap.nudgePreference !== 'off' && snap.candidates !== undefined) {
                        const prevSeen = seenNudgeIdsByWorkspace.get(entry.workspaceId) ?? new Set<string>()
                        const liveIds = new Set(Array.map(snap.candidates, c => c.id))
                        const urgentOnly = snap.nudgePreference === 'urgent-only'
                        for (const c of snap.candidates) {
                          if (prevSeen.has(c.id))
                            continue
                          if (urgentOnly && !c.urgent)
                            continue
                          yield* Queue.offer(nudgeQueue, {
                            workspaceId: entry.workspaceId,
                            candidate: c,
                          })
                        }
                        seenNudgeIdsByWorkspace.set(entry.workspaceId, liveIds)
                        yield* nudgeArbiter.recordDesktopHandled(entry.workspaceId, liveIds)
                      }
                    }
                    else if (snap.presenceVersion !== prevPresence) {
                      lastPresenceVersions.set(entry.workspaceId, snap.presenceVersion)
                      out.push({
                        _tag: 'WorkspaceInvalidated',
                        workspaceId: entry.workspaceId,
                        revision: snap.revision,
                        reason: 'presence',
                      })
                    }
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
        }),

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
                  GLOBAL_OVERVIEW_REACTIVITY_KEY,
                ])
                yield* Effect.addFinalizer(() =>
                  ws.presence.markDisconnected(key).pipe(
                    Effect.andThen(reactivity.invalidate([
                      reactivityKey(workspaceId, 'presence'),
                      GLOBAL_OVERVIEW_REACTIVITY_KEY,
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
              const suppressedByDesktopIds = new Set<string>()
              let lastDisconnectEpoch = yield* nudgeArbiter.disconnectEpoch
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
                      const liveIds = new Set(Array.map(candidates, c => c.id))
                      for (const id of [...suppressedByDesktopIds]) {
                        if (!liveIds.has(id))
                          suppressedByDesktopIds.delete(id)
                      }
                      const desktopPresenting = yield* nudgeArbiter.hasDesktopPresenter
                      const currentEpoch = yield* nudgeArbiter.disconnectEpoch
                      const desktopHandled = yield* nudgeArbiter.getDesktopHandled(workspaceId)
                      if (desktopPresenting) {
                        for (const id of liveIds)
                          suppressedByDesktopIds.add(id)
                      }
                      else {
                        if (currentEpoch !== lastDisconnectEpoch) {
                          lastDisconnectEpoch = currentEpoch
                          for (const id of desktopHandled) {
                            if (liveIds.has(id))
                              suppressedByDesktopIds.add(id)
                          }
                        }
                        for (const candidate of candidates) {
                          if (!suppressedByDesktopIds.has(candidate.id) && !desktopHandled.has(candidate.id))
                            yield* Queue.offer(nudgeQueue, candidate)
                        }
                      }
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
