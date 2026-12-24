import type { ManagedLifecyclePort } from '@/wake/ports'
import type { Mate, Track, WakeJob, WorkspaceMateView } from '@/wire'
import { pid } from 'node:process'
import { Array, Context, Effect, Layer, Option, Schema } from 'effect'
import { Headers, HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import {
  authorizeControlWrite,
  authorizeMateUpdate,
  authorizeNoticeEmit,
  authorizeTrackSummaryWrite,
  authorizeWakeDone,
  authorizeWakeDoneAbsent,
} from '@/core/auth'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { deriveActiveReworks, deriveInbox, deriveWaiting } from '@/core/projections'
import {
  prepareMateCreate,
  prepareMateUpdate,
  prepareTrackOpen,
  prepareTrackSummary,
} from '@/core/transitions'
import { reactivityKey } from '@/storage/store'
import {
  AnchorDaemonApi,
  CALLER_HEADER,
  CallerAuth,
  CurrentCaller,
  decodeCallerHeader,
  Fault,
  MateCreateResponse,
  MateId,
  MateUpdateResponse,
  Nat,
  TrackOpenResponse,
  TrackSummaryResponse,
  WakeDoneResponse,
} from '@/wire'
import {
  handleAssignmentAttach,
  handleAssignmentBindSession,
  handleAssignmentDispatch,
  handleAssignmentHandover,
} from './assignments'
import {
  handleAskCancel,
  handleAskOpen,
  handleAskReopen,
  handleAskReply,
  handleCoordCancel,
  handleCoordOpen,
  handleCoordRespond,
  handleFollowupUpdate,
  handleLeaseAcquire,
  handleLeaseRelease,
  handleNoticeAck,
  handleWakeSend,
} from './collaboration'
import {
  handleAuditList,
  handleDecisionExport,
  handleDecisionList,
  handleDecisionRecord,
} from './decisions'
import {
  handleAssignmentUnbind,
  handleDeliverCancel,
  handleDeliverEscalate,
  handleDeliverEvidence,
  handleDeliverReopen,
  handleDeliverSettle,
  handleDeliverSubmit,
  handleMateEnd,
  handleRuntimeReset,
  handleTrackRetire,
  handleTrackRetireCheck,
} from './delivers'
import { PresetResolverService } from './presets'
import { WorkspaceRegistry } from './workspaces'

export class DaemonRuntimeInfo extends Context.Service<
  DaemonRuntimeInfo,
  { readonly socketPath: string }
>()('anchor/daemon/rest/DaemonRuntimeInfo') {}

export class ManagedLifecycleService extends Context.Service<
  ManagedLifecycleService,
  Option.Option<ManagedLifecyclePort>
>()('anchor/daemon/rest/ManagedLifecycleService') {}

const decodeNat = Schema.decodeEffect(Nat)
const decodeMateId = Schema.decodeEffect(MateId)

export const CallerAuthLive = Layer.succeed(
  CallerAuth,
  CallerAuth.of(httpEffect =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const rawHeader = Option.getOrUndefined(Headers.get(request.headers, CALLER_HEADER))
      const caller = yield* decodeCallerHeader(rawHeader)
      return yield* Effect.provideService(httpEffect, CurrentCaller, caller)
    }),
  ),
)

function partitionMateTracks(tracks: ReadonlyArray<Track>): {
  readonly activeTrack: Track | undefined
  readonly retiredTracks: Array<Track>
} {
  let activeTrack: Track | undefined
  const retiredTracks: Array<Track> = []
  for (const track of tracks) {
    if (track.status === 'active')
      activeTrack = track
    else
      retiredTracks.push(track)
  }
  return { activeTrack, retiredTracks }
}

export const RestHandlersLive = HttpApiBuilder.group(
  AnchorDaemonApi,
  'rest',
  Effect.fn(function* (handlers) {
    const registry = yield* WorkspaceRegistry
    const runtimeInfo = yield* DaemonRuntimeInfo
    const lifecycleOpt = yield* ManagedLifecycleService
    const presetResolver = yield* PresetResolverService
    const reactivity = yield* Reactivity.Reactivity

    return handlers.handleAll({
      status: () =>
        Effect.gen(function* () {
          const currentPid = yield* decodeNat(pid).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          return {
            version: 'v1' as const,
            ok: true as const,
            pid: currentPid,
            socketPath: runtimeInfo.socketPath,
          }
        }),

      workspaceOpen: ({ payload }) => registry.openWorkspace(payload.rootPath),

      view: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withReadSnapshot(
              Effect.gen(function* () {
                const revision = yield* ws.store.getRevision()
                const firstmateLeaseOpt = yield* ws.store.getActiveLeaseFull()
                const firstmateLease = Option.getOrUndefined(firstmateLeaseOpt)
                const firstmateWakes = yield* ws.store.listFirstmateWakes()
                const allWakes = yield* ws.store.listAllWakes()
                const mates = yield* ws.store.listMates()
                const tracks = yield* ws.store.listTracks()
                const assignments = yield* ws.store.listAssignments()
                const asks = yield* ws.store.listAsks()
                const followups = yield* ws.store.listUnresolvedFollowups()
                const coords = yield* ws.store.listOpenCoords()
                const delivers = yield* ws.store.listDelivers()
                const reworkObligations = deriveActiveReworks(delivers)
                const notices = yield* ws.store.listNotices()
                const assignmentByMate = new Map(Array.map(assignments, a => [a.mateId, a] as const))
                const tracksByMate = new Map<string, Array<Track>>()
                for (const track of tracks) {
                  const list = tracksByMate.get(track.mateId) ?? []
                  list.push(track)
                  tracksByMate.set(track.mateId, list)
                }
                const wakesByMate = new Map<string, Array<WakeJob>>()
                for (const wake of allWakes) {
                  if (wake.target._tag !== 'Mate')
                    continue
                  const list = wakesByMate.get(wake.target.mateId) ?? []
                  list.push(wake)
                  wakesByMate.set(wake.target.mateId, list)
                }

                const mateViews: Array<WorkspaceMateView> = []
                for (const mate of mates) {
                  if (mate.status === 'ended')
                    continue
                  const mateTracks = tracksByMate.get(mate.mateId) ?? []
                  const { activeTrack, retiredTracks } = partitionMateTracks(mateTracks)
                  const wakes = wakesByMate.get(mate.mateId) ?? []
                  const assignment = assignmentByMate.get(mate.mateId)
                  const presence = yield* ws.presence.get(mateStationKey(mate.mateId))
                  mateViews.push({
                    mate,
                    retiredTracks,
                    wakes,
                    presence,
                    ...(activeTrack !== undefined
                      ? { activeTrack }
                      : {}),
                    ...(assignment !== undefined
                      ? { assignment }
                      : {}),
                  })
                }

                const firstmatePresence = yield* ws.presence.get(firstmateStationKey())
                const inbox = deriveInbox({
                  asks,
                  delivers,
                  wakes: allWakes,
                  notices,
                })
                const waiting = deriveWaiting({ asks, followups, coords, delivers })

                return {
                  workspaceId: params.workspaceId,
                  revision,
                  firstmatePresence,
                  firstmateWakes,
                  mates: mateViews,
                  asks,
                  followups,
                  coords,
                  delivers,
                  reworkObligations,
                  notices,
                  inbox,
                  waiting,
                  ...(firstmateLease !== undefined
                    ? { firstmateLease }
                    : {}),
                }
              }),
            )
          }),
        ),

      mateCreate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                yield* authorizeControlWrite(caller, activeLease)
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'mate.create',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    mateId: payload.mateId,
                    mandate: payload.mandate,
                    standing: payload.standing,
                    continuity: payload.continuity ?? null,
                  },
                  responseSchema: MateCreateResponse,
                  execute: Effect.gen(function* () {
                    const existing = yield* ws.store.getMate(payload.mateId)
                    const mate = yield* prepareMateCreate({
                      mateId: payload.mateId,
                      mandate: payload.mandate,
                      standing: payload.standing,
                      continuity: payload.continuity,
                      existing,
                    })
                    yield* ws.store.insertMate(mate)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'mate.create',
                      mateId: mate.mateId,
                      caller,
                      payload: mate,
                    })
                    yield* ws.store.invalidate(['mates', 'audit'])
                    return { mate, revision }
                  }),
                })
              }),
            )
          }),
        ),

      mateShow: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withReadSnapshot(
              Effect.gen(function* () {
                const mateOpt = yield* ws.store.getMate(params.mateId)
                if (Option.isNone(mateOpt)) {
                  return yield* Fault.make({
                    code: 'NOT_FOUND',
                    message: `Mate ${params.mateId} not found.`,
                  })
                }
                const revision = yield* ws.store.getRevision()
                const mateTracks = yield* ws.store.listTracksByMate(params.mateId)
                const { activeTrack, retiredTracks } = partitionMateTracks(mateTracks)
                const assignmentOpt = yield* ws.store.getAssignment(params.mateId)
                const assignment = Option.getOrUndefined(assignmentOpt)
                const wakes = yield* ws.store.listWakesByMate(params.mateId)
                return {
                  workspaceId: params.workspaceId,
                  revision,
                  mate: mateOpt.value,
                  retiredTracks,
                  wakes,
                  ...(activeTrack !== undefined
                    ? { activeTrack }
                    : {}),
                  ...(assignment !== undefined
                    ? { assignment }
                    : {}),
                }
              }),
            )
          }),
        ),

      mateUpdate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                const currentAssignment = yield* ws.store.getAssignment(params.mateId)
                const mutatesDelegation = payload.mandate !== undefined || payload.standing !== undefined
                yield* authorizeMateUpdate(
                  caller,
                  params.mateId,
                  mutatesDelegation,
                  currentAssignment,
                  activeLease,
                )
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'mate.update',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    mateId: params.mateId,
                    mandate: payload.mandate ?? null,
                    standing: payload.standing ?? null,
                    continuity: payload.continuity ?? null,
                  },
                  responseSchema: MateUpdateResponse,
                  execute: Effect.gen(function* () {
                    const existing = yield* ws.store.getMate(params.mateId)
                    const updated = yield* prepareMateUpdate({
                      mateId: params.mateId,
                      existing,
                      mandate: payload.mandate,
                      standing: payload.standing,
                      continuity: payload.continuity,
                    })
                    yield* ws.store.updateMate(updated)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'mate.update',
                      mateId: updated.mateId,
                      caller,
                      payload: updated,
                    })
                    yield* ws.store.invalidate(['mates', 'audit'])
                    return { mate: updated, revision }
                  }),
                })
              }),
            )
          }),
        ),

      mateEnd: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleMateEnd({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
            })
          }),
        ),

      trackOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                yield* authorizeControlWrite(caller, activeLease)
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'track.open',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    trackId: payload.trackId,
                    title: payload.title,
                    mateId: payload.mateId ?? null,
                    summary: payload.summary ?? null,
                  },
                  responseSchema: TrackOpenResponse,
                  execute: Effect.gen(function* () {
                    const existingTrack = yield* ws.store.getTrack(payload.trackId)
                    let mate: Mate
                    let createdAutoMate = false
                    if (payload.mateId !== undefined) {
                      const mateOpt = yield* ws.store.getMate(payload.mateId)
                      if (Option.isNone(mateOpt)) {
                        return yield* Fault.make({
                          code: 'NOT_FOUND',
                          message: `Mate ${payload.mateId} not found.`,
                        })
                      }
                      mate = mateOpt.value
                    }
                    else {
                      const autoMateId = yield* decodeMateId(payload.trackId).pipe(
                        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
                      )
                      const existingMate = yield* ws.store.getMate(autoMateId)
                      mate = yield* prepareMateCreate({
                        mateId: autoMateId,
                        mandate: payload.title,
                        standing: false,
                        existing: existingMate,
                      })
                      createdAutoMate = true
                    }

                    const mateActiveTrack = createdAutoMate
                      ? Option.none<Track>()
                      : yield* ws.store.getActiveTrackByMate(mate.mateId)
                    const track = yield* prepareTrackOpen({
                      trackId: payload.trackId,
                      title: payload.title,
                      mate,
                      summary: payload.summary,
                      existingTrack,
                      mateActiveTrack,
                    })
                    if (createdAutoMate)
                      yield* ws.store.insertMate(mate)
                    yield* ws.store.insertTrack(track)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'track.open',
                      mateId: mate.mateId,
                      trackId: track.trackId,
                      caller,
                      payload: { mate, track, autoCreatedMate: createdAutoMate },
                    })
                    yield* ws.store.invalidate(
                      createdAutoMate
                        ? ['mates', 'tracks', 'audit']
                        : ['tracks', 'audit'],
                    )
                    return { mate, track, revision }
                  }),
                })
              }),
            )
          }),
        ),

      trackSummary: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
                  return yield* Fault.make({
                    code: 'FORBIDDEN',
                    message: 'track.summary requires explicit non-NoticeOnly caller identity.',
                  })
                }
                const existingTrack = yield* ws.store.getTrack(params.trackId)
                if (Option.isNone(existingTrack)) {
                  if (caller.value._tag === 'Firstmate') {
                    yield* authorizeControlWrite(caller, activeLease)
                  }
                  else if (caller.value._tag === 'Mate') {
                    const selfAssign = yield* ws.store.getAssignment(caller.value.mateId)
                    yield* authorizeTrackSummaryWrite(caller, caller.value.mateId, selfAssign, activeLease)
                  }
                  return yield* Fault.make({
                    code: 'NOT_FOUND',
                    message: `Track ${params.trackId} not found.`,
                  })
                }
                const ownerMateId = existingTrack.value.mateId
                const currentAssignment = yield* ws.store.getAssignment(ownerMateId)
                yield* authorizeTrackSummaryWrite(caller, ownerMateId, currentAssignment, activeLease)
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'track.summary',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    trackId: params.trackId,
                    summary: payload.summary,
                  },
                  responseSchema: TrackSummaryResponse,
                  execute: Effect.gen(function* () {
                    const updatedTrack = yield* prepareTrackSummary({
                      track: existingTrack,
                      trackId: params.trackId,
                      summary: payload.summary,
                    })
                    yield* ws.store.updateTrackSummary(params.trackId, payload.summary)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'track.summary',
                      mateId: ownerMateId,
                      trackId: params.trackId,
                      caller,
                      payload: { summary: payload.summary },
                    })
                    yield* ws.store.invalidate(['tracks', 'audit'])
                    return { track: updatedTrack, revision }
                  }),
                })
              }),
            )
          }),
        ),

      trackRetireCheck: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackRetireCheck({
              ws,
              trackId: params.trackId,
            })
          }),
        ),

      trackRetire: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackRetire({
              ws,
              trackId: params.trackId,
              caller,
              payload,
            })
          }),
        ),

      assignmentDispatch: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentDispatch({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
              presetResolver,
            })
          }),
        ),

      assignmentAttach: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentAttach({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              presetResolver,
            })
          }),
        ),

      assignmentBindSession: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentBindSession({
              ws,
              mateId: params.mateId,
              caller,
              payload,
            })
          }),
        ),

      assignmentHandover: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentHandover({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
              presetResolver,
            })
          }),
        ),

      assignmentUnbind: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentUnbind({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
            })
          }),
        ),

      wakeDone: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                const wakeOpt = yield* ws.store.getWake(payload.wakeId)
                if (Option.isNone(wakeOpt)) {
                  const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
                    ? yield* ws.store.getAssignment(caller.value.mateId)
                    : Option.none()
                  yield* authorizeWakeDoneAbsent(caller, callerAssignment, activeLease)
                }
                else {
                  const wake = wakeOpt.value
                  const currentAssignment = wake.target._tag === 'Mate'
                    ? yield* ws.store.getAssignment(wake.target.mateId)
                    : Option.none()
                  yield* authorizeWakeDone(caller, wake, currentAssignment, activeLease)
                }

                const fingerprint = {
                  wakeId: payload.wakeId,
                  caller: Option.getOrNull(caller),
                }
                const cached = yield* ws.store.lookupOperation({
                  opId: payload.opId,
                  verb: 'wake.done',
                  fingerprint,
                  responseSchema: WakeDoneResponse,
                })
                if (Option.isSome(cached))
                  return cached.value

                if (Option.isNone(wakeOpt)) {
                  const revision = yield* ws.store.getRevision()
                  return { wakeId: payload.wakeId, cleared: false, revision }
                }

                const wake = wakeOpt.value
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'wake.done',
                  fingerprint,
                  responseSchema: WakeDoneResponse,
                  execute: Effect.gen(function* () {
                    const cleared = yield* ws.store.deleteWake(wake.wakeId)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'wake.done',
                      mateId: wake.target._tag === 'Mate'
                        ? wake.target.mateId
                        : undefined,
                      caller,
                      payload: { wakeId: wake.wakeId, cleared },
                    })
                    yield* ws.store.invalidate(['wakes', 'audit'])
                    return { wakeId: wake.wakeId, cleared, revision }
                  }),
                })
              }),
            )
          }),
        ),

      wakeSend: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleWakeSend({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      leaseAcquire: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleLeaseAcquire({ ws, caller, payload })
          }),
        ),

      leaseRelease: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleLeaseRelease({ ws, caller, payload })
          }),
        ),

      askOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskOpen({ ws, caller, payload })
          }),
        ),

      askReply: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskReply({
              ws,
              workspaceId: params.workspaceId,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      askCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskCancel({
              ws,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      askReopen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskReopen({
              ws,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      followupUpdate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleFollowupUpdate({
              ws,
              followupId: params.followupId,
              caller,
              payload,
            })
          }),
        ),

      coordOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordOpen({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      coordRespond: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordRespond({
              ws,
              workspaceId: params.workspaceId,
              coordId: params.coordId,
              caller,
              payload,
            })
          }),
        ),

      coordCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordCancel({
              ws,
              coordId: params.coordId,
              caller,
              payload,
            })
          }),
        ),

      decisionRecord: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionRecord({ ws, caller, payload })
          }),
        ),

      decisionList: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionList({
              ws,
              workspaceId: params.workspaceId,
              trackId: query.trackId,
              mateId: query.mateId,
              includeSuperseded: query.includeSuperseded === 'true',
              heavyOnly: query.heavyOnly === 'true',
            })
          }),
        ),

      decisionExport: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionExport({
              ws,
              workspaceId: params.workspaceId,
              trackId: query.trackId,
            })
          }),
        ),

      deliverSubmit: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverSubmit({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      deliverEvidence: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverEvidence({
              ws,
              workspaceId: params.workspaceId,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverEscalate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverEscalate({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverSettle: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverSettle({
              ws,
              workspaceId: params.workspaceId,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverCancel({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverReopen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverReopen({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      runtimeReset: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleRuntimeReset({
              ws,
              caller,
              payload,
            })
          }),
        ),

      auditList: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAuditList({
              ws,
              workspaceId: params.workspaceId,
              afterSeq: query.afterSeq,
              limit: query.limit,
              mateId: query.mateId,
              trackId: query.trackId,
            })
          }),
        ),

      noticeEmit: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            yield* authorizeNoticeEmit(caller)
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const notice = payload.trackId !== undefined
                  ? {
                      noticeId: payload.noticeId,
                      workspace: params.workspaceId,
                      trackId: payload.trackId,
                      kind: payload.kind,
                      summary: payload.summary,
                      evidence: payload.evidence,
                    }
                  : {
                      noticeId: payload.noticeId,
                      workspace: params.workspaceId,
                      kind: payload.kind,
                      summary: payload.summary,
                      evidence: payload.evidence,
                    }
                const inserted = yield* ws.store.insertNoticeIdempotent(notice)
                if (!inserted.duplicate)
                  yield* ws.store.invalidate(['notices'])
                return inserted
              }),
            )
          }),
        ),

      noticeAck: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleNoticeAck({
              ws,
              noticeId: params.noticeId,
              caller,
              payload,
            })
          }),
        ),

      presenceReport: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            if (Option.isNone(caller) || (caller.value._tag !== 'Firstmate' && caller.value._tag !== 'Mate')) {
              return yield* Fault.make({
                code: 'FORBIDDEN',
                message: 'presence.report requires active Firstmate or Mate caller identity.',
              })
            }
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            if (caller.value._tag === 'Firstmate') {
              const activeLease = yield* ws.store.getActiveLease()
              yield* authorizeControlWrite(caller, activeLease)
              const presence = yield* ws.presence.report(firstmateStationKey(), payload.status)
              yield* reactivity.invalidate([
                reactivityKey(params.workspaceId, 'presence'),
              ])
              return {
                station: { _tag: 'Firstmate' as const },
                presence,
              }
            }
            const currentAssignment = yield* ws.store.getAssignment(caller.value.mateId)
            yield* authorizeMateUpdate(caller, caller.value.mateId, false, currentAssignment, Option.none())
            const presence = yield* ws.presence.report(mateStationKey(caller.value.mateId), payload.status)
            yield* reactivity.invalidate([
              reactivityKey(params.workspaceId, 'presence'),
            ])
            return {
              station: { _tag: 'Mate' as const, mateId: caller.value.mateId },
              presence,
            }
          }),
        ),
    })
  }),
)
