import type { Reactivity } from 'effect/reactivity'
import type { RegisteredWorkspaceEntry, WorkspaceRuntime } from './workspaces'
import type {
  Caller,
  DaemonStatus,
  Mate,
  MateCreatePayload,
  MateId,
  MateUpdatePayload,
  NoticeEmitPayload,
  OverviewResponse,
  OverviewWorkspaceEntry,
  PresenceReportPayload,
  Track,
  TrackId,
  TrackOpenPayload,
  TrackSummaryPayload,
  WakeDonePayload,
  WakeJob,
  WorkspaceId,
  WorkspaceMateView,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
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
import { GLOBAL_OVERVIEW_REACTIVITY_KEY, reactivityKey } from '@/storage/store'
import {
  Fault,
  MateCreateResponse,
  MateId as MateIdSchema,
  MateUpdateResponse,
  TrackOpenResponse,
  TrackSummaryResponse,
  WakeDoneResponse,
} from '@/wire'

const decodeMateId = Schema.decodeEffect(MateIdSchema)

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

export const handleView = Effect.fn('daemon/governance/handleView')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
}) {
  const { ws, workspaceId } = input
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
        workspaceId,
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
})

export const handleOverview = Effect.fn('daemon/governance/handleOverview')(function* (input: {
  readonly daemon: DaemonStatus
  readonly registered: ReadonlyArray<RegisteredWorkspaceEntry>
  readonly borrowWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<WorkspaceRuntime, Fault, import('effect').Scope.Scope>
}): Effect.fn.Return<OverviewResponse> {
  const workspaces: Array<OverviewWorkspaceEntry> = []
  for (const entry of input.registered) {
    const item = yield* Effect.scoped(
      Effect.gen(function* () {
        const ws = yield* input.borrowWorkspace(entry.workspaceId)
        const view = yield* handleView({ ws, workspaceId: entry.workspaceId })
        return {
          _tag: 'Ready' as const,
          workspaceId: entry.workspaceId,
          rootPath: entry.rootPath,
          view,
        } satisfies OverviewWorkspaceEntry
      }),
    ).pipe(
      Effect.catch(err =>
        Effect.succeed<OverviewWorkspaceEntry>({
          _tag: 'Unavailable' as const,
          workspaceId: entry.workspaceId,
          rootPath: entry.rootPath,
          fault: err,
        }),
      ),
    )
    workspaces.push(item)
  }
  return {
    daemon: input.daemon,
    workspaces,
  }
})

export const handleMateCreate = Effect.fn('daemon/governance/handleMateCreate')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: MateCreatePayload
}) {
  const { ws, caller, payload } = input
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
})

export const handleMateShow = Effect.fn('daemon/governance/handleMateShow')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
}) {
  const { ws, workspaceId, mateId } = input
  return yield* ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const mateOpt = yield* ws.store.getMate(mateId)
      if (Option.isNone(mateOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Mate ${mateId} not found.`,
        })
      }
      const revision = yield* ws.store.getRevision()
      const mateTracks = yield* ws.store.listTracksByMate(mateId)
      const { activeTrack, retiredTracks } = partitionMateTracks(mateTracks)
      const assignmentOpt = yield* ws.store.getAssignment(mateId)
      const assignment = Option.getOrUndefined(assignmentOpt)
      const wakes = yield* ws.store.listWakesByMate(mateId)
      return {
        workspaceId,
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
})

export const handleMateUpdate = Effect.fn('daemon/governance/handleMateUpdate')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: MateUpdatePayload
}) {
  const { ws, mateId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const currentAssignment = yield* ws.store.getAssignment(mateId)
      const mutatesDelegation = payload.mandate !== undefined || payload.standing !== undefined
      yield* authorizeMateUpdate(caller, mateId, mutatesDelegation, currentAssignment, activeLease)
      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'mate.update',
        fingerprint: {
          caller: Option.getOrNull(caller),
          mateId,
          mandate: payload.mandate ?? null,
          standing: payload.standing ?? null,
          continuity: payload.continuity ?? null,
        },
        responseSchema: MateUpdateResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getMate(mateId)
          const updated = yield* prepareMateUpdate({
            mateId,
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
})

export const handleTrackOpen = Effect.fn('daemon/governance/handleTrackOpen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: TrackOpenPayload
}) {
  const { ws, caller, payload } = input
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
})

export const handleTrackSummary = Effect.fn('daemon/governance/handleTrackSummary')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
  readonly caller: Option.Option<Caller>
  readonly payload: TrackSummaryPayload
}) {
  const { ws, trackId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'track.summary requires explicit non-NoticeOnly caller identity.',
        })
      }
      const existingTrack = yield* ws.store.getTrack(trackId)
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
          message: `Track ${trackId} not found.`,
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
          trackId,
          summary: payload.summary,
        },
        responseSchema: TrackSummaryResponse,
        execute: Effect.gen(function* () {
          const updatedTrack = yield* prepareTrackSummary({
            track: existingTrack,
            trackId,
            summary: payload.summary,
          })
          yield* ws.store.updateTrackSummary(trackId, payload.summary)
          const revision = yield* ws.store.appendAudit({
            verb: 'track.summary',
            mateId: ownerMateId,
            trackId,
            caller,
            payload: { summary: payload.summary },
          })
          yield* ws.store.invalidate(['tracks', 'audit'])
          return { track: updatedTrack, revision }
        }),
      })
    }),
  )
})

export const handleWakeDone = Effect.fn('daemon/governance/handleWakeDone')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: WakeDonePayload
}) {
  const { ws, caller, payload } = input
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
})

export const handleNoticeEmit = Effect.fn('daemon/governance/handleNoticeEmit')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: NoticeEmitPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  yield* authorizeNoticeEmit(caller)
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const notice = payload.trackId !== undefined
        ? {
            noticeId: payload.noticeId,
            workspace: workspaceId,
            trackId: payload.trackId,
            kind: payload.kind,
            summary: payload.summary,
            evidence: payload.evidence,
          }
        : {
            noticeId: payload.noticeId,
            workspace: workspaceId,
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
})

export const handlePresenceReport = Effect.fn('daemon/governance/handlePresenceReport')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: PresenceReportPayload
  readonly reactivity: Effect.Success<typeof Reactivity.Reactivity>
}) {
  const { ws, workspaceId, caller, payload, reactivity } = input
  if (Option.isNone(caller) || (caller.value._tag !== 'Firstmate' && caller.value._tag !== 'Mate')) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'presence.report requires active Firstmate or Mate caller identity.',
    })
  }
  if (caller.value._tag === 'Firstmate') {
    const activeLease = yield* ws.store.getActiveLease()
    yield* authorizeControlWrite(caller, activeLease)
    const presence = yield* ws.presence.report(firstmateStationKey(), payload.status)
    yield* reactivity.invalidate([
      reactivityKey(workspaceId, 'presence'),
      GLOBAL_OVERVIEW_REACTIVITY_KEY,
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
    reactivityKey(workspaceId, 'presence'),
    GLOBAL_OVERVIEW_REACTIVITY_KEY,
  ])
  return {
    station: { _tag: 'Mate' as const, mateId: caller.value.mateId },
    presence,
  }
})
