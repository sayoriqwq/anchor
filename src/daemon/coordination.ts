import type { WorkspaceRuntime } from './workspaces'
import type {
  Caller,
  CoordCancelPayload,
  CoordId,
  CoordOpenPayload,
  CoordRespondPayload,
  Id,
  NoticeAckPayload,
  TrackId,
  WakeSendPayload,
  WakeTarget,
  WorkspaceId,
} from '@/wire'
import { Effect, Option } from 'effect'
import {
  authorizeControlWrite,
  authorizeCoordCancel,
  authorizeCoordOpen,
  authorizeNonNoticeCaller,
  authorizeWakeSend,
} from '@/core/auth'
import {
  prepareCoordCancel,
  prepareCoordOpen,
  prepareCoordRespond,
  prepareVerticalWake,
} from '@/core/collaboration'
import {
  CoordCancelResponse,
  CoordOpenResponse,
  CoordRespondResponse,
  Fault,
  NoticeAckResponse,
  WakeSendResponse,
} from '@/wire'

export const handleCoordOpen = Effect.fn('daemon/coordination/handleCoordOpen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordOpenPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const requesterMateId = yield* authorizeCoordOpen(caller, callerAssignment)
      const mateOpt = yield* ws.store.getMate(requesterMateId)
      if (Option.isNone(mateOpt) || mateOpt.value.status === 'ended') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Mate ${requesterMateId} is not active.`,
        })
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.open',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId: payload.coordId,
          trackId: payload.trackId ?? null,
          summary: payload.summary,
          relatedAskId: payload.relatedAskId ?? null,
        },
        responseSchema: CoordOpenResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getCoord(payload.coordId)
          const track = payload.trackId !== undefined
            ? yield* ws.store.getTrack(payload.trackId)
            : Option.none()
          if (payload.relatedAskId !== undefined) {
            const relAsk = yield* ws.store.getAsk(payload.relatedAskId)
            if (Option.isNone(relAsk)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Related ask ${payload.relatedAskId} not found.`,
              })
            }
          }
          const activeLease = yield* ws.store.getActiveLease()
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.open',
            mateId: requesterMateId,
            trackId: payload.trackId,
            caller,
            payload: {
              coordId: payload.coordId,
              summary: payload.summary,
              relatedAskId: payload.relatedAskId ?? null,
            },
          })
          const prepared = yield* prepareCoordOpen({
            workspaceId,
            coordId: payload.coordId,
            requesterMateId,
            track,
            trackId: payload.trackId,
            summary: payload.summary,
            relatedAskId: payload.relatedAskId,
            existing,
            activeLeaseGen: activeLease,
            auditSeq: revision,
            at,
          })
          yield* ws.store.insertCoord(prepared.coord)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: payload.trackId })
          yield* ws.store.invalidate(
            prepared.wake !== undefined
              ? ['coords', 'wakes', 'audit']
              : ['coords', 'audit'],
          )
          return {
            coord: prepared.coord,
            revision,
            ...(prepared.wake !== undefined
              ? { wake: prepared.wake }
              : {}),
          }
        }),
      })
    }),
  )
})

export const handleCoordRespond = Effect.fn('daemon/coordination/handleCoordRespond')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly coordId: CoordId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordRespondPayload
}) {
  const { ws, workspaceId, coordId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.respond',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId,
          response: payload.response,
        },
        responseSchema: CoordRespondResponse,
        execute: Effect.gen(function* () {
          const coordOpt = yield* ws.store.getCoord(coordId)
          if (Option.isNone(coordOpt)) {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Coordination ${coordId} not found.`,
            })
          }
          const coord = coordOpt.value
          const requesterAssignment = yield* ws.store.getAssignment(coord.requesterMateId)
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.respond',
            mateId: coord.requesterMateId,
            trackId: coord.trackId,
            caller,
            payload: { coordId, response: payload.response },
          })
          const prepared = yield* prepareCoordRespond({
            workspaceId,
            coord,
            response: payload.response,
            requesterAssignment,
            auditSeq: revision,
            at,
          })
          yield* ws.store.updateCoord(prepared.coord)
          yield* ws.store.deleteQueuedWakesByCauseCoord(coordId)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: coord.trackId })
          yield* ws.store.invalidate(['coords', 'wakes', 'audit'])
          return {
            coord: prepared.coord,
            revision,
            ...(prepared.wake !== undefined
              ? { wake: prepared.wake }
              : {}),
          }
        }),
      })
    }),
  )
})

export const handleCoordCancel = Effect.fn('daemon/coordination/handleCoordCancel')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly coordId: CoordId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordCancelPayload
}) {
  const { ws, coordId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'coord.cancel')
      const coordOpt = yield* ws.store.getCoord(coordId)
      if (Option.isNone(coordOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Coordination ${coordId} not found.` })
      const coord = coordOpt.value
      yield* authorizeCoordCancel(caller, coord, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.cancel',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId,
          reason: payload.reason,
        },
        responseSchema: CoordCancelResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const cancelled = yield* prepareCoordCancel({
            coord,
            reason: payload.reason,
            at,
          })
          yield* ws.store.updateCoord(cancelled)
          yield* ws.store.deleteQueuedWakesByCauseCoord(coordId)
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.cancel',
            mateId: coord.requesterMateId,
            trackId: coord.trackId,
            caller,
            payload: { coordId, reason: payload.reason },
          })
          yield* ws.store.invalidate(['coords', 'wakes', 'audit'])
          return { coord: cancelled, revision }
        }),
      })
    }),
  )
})

export const handleWakeSend = Effect.fn('daemon/coordination/handleWakeSend')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: WakeSendPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeWakeSend(caller, payload.target, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'wake.send',
        fingerprint: {
          caller: Option.getOrNull(caller),
          target: payload.target,
          agentStatement: payload.agentStatement ?? null,
          userQuote: payload.userQuote ?? null,
          quoteOrigin: payload.quoteOrigin ?? null,
          urgent: payload.urgent ?? false,
        },
        responseSchema: WakeSendResponse,
        execute: Effect.gen(function* () {
          let wakeTarget: WakeTarget
          let targetTrackId = Option.none<TrackId>()

          if (payload.target._tag === 'Firstmate') {
            if (Option.isNone(activeLease)) {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: 'No active Firstmate lease to wake.',
              })
            }
            wakeTarget = { _tag: 'Firstmate', leaseGen: activeLease.value }
          }
          else {
            const mateOpt = yield* ws.store.getMate(payload.target.mateId)
            if (Option.isNone(mateOpt)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Mate ${payload.target.mateId} not found.`,
              })
            }
            if (mateOpt.value.status === 'ended') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${payload.target.mateId} has ended.`,
              })
            }
            const assignOpt = yield* ws.store.getAssignment(payload.target.mateId)
            if (Option.isNone(assignOpt) || assignOpt.value.state._tag === 'Unbound') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${payload.target.mateId} has no active assignment to wake.`,
              })
            }
            const activeTrack = yield* ws.store.getActiveTrackByMate(payload.target.mateId)
            targetTrackId = Option.map(activeTrack, t => t.trackId)
            wakeTarget = {
              _tag: 'Mate',
              mateId: payload.target.mateId,
              generation: assignOpt.value.generation,
            }
          }

          const revision = yield* ws.store.appendAudit({
            verb: 'wake.send',
            mateId: payload.target._tag === 'Mate'
              ? payload.target.mateId
              : undefined,
            trackId: Option.getOrUndefined(targetTrackId),
            caller,
            payload: {
              target: wakeTarget,
              urgent: payload.urgent ?? false,
              hasUserQuote: payload.userQuote !== undefined,
              hasAgentStatement: payload.agentStatement !== undefined,
              ...(payload.userQuote !== undefined
                ? { userQuote: payload.userQuote }
                : {}),
              ...(payload.agentStatement !== undefined
                ? { agentStatement: payload.agentStatement }
                : {}),
            },
          })

          const wake = yield* prepareVerticalWake({
            workspaceId,
            opId: payload.opId,
            target: wakeTarget,
            trackId: Option.getOrUndefined(targetTrackId),
            agentStatement: payload.agentStatement,
            userQuote: payload.userQuote,
            quoteOrigin: payload.quoteOrigin,
            urgent: payload.urgent ?? false,
            auditSeq: revision,
          })

          yield* ws.store.insertWake(wake, {
            trackId: Option.getOrUndefined(targetTrackId),
          })
          yield* ws.store.invalidate(['wakes', 'audit'])
          return { wake, revision }
        }),
      })
    }),
  )
})

export const handleNoticeAck = Effect.fn('daemon/coordination/handleNoticeAck')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly noticeId: Id
  readonly caller: Option.Option<Caller>
  readonly payload: NoticeAckPayload
}) {
  const { ws, noticeId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'notice.ack',
        fingerprint: {
          caller: Option.getOrNull(caller),
          noticeId,
        },
        responseSchema: NoticeAckResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getNoticeRow(noticeId)
          if (Option.isNone(existing)) {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Notice ${noticeId} not found.`,
            })
          }
          const acked = yield* ws.store.ackNotice(noticeId)
          if (!acked) {
            const revision = yield* ws.store.getRevision()
            return { noticeId, acked: false, revision }
          }
          const revision = yield* ws.store.appendAudit({
            verb: 'notice.ack',
            trackId: existing.value.track_id ?? undefined,
            caller,
            payload: { noticeId },
          })
          yield* ws.store.invalidate(['notices', 'audit'])
          return { noticeId, acked: true, revision }
        }),
      })
    }),
  )
})
