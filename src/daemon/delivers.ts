import type { WorkspaceRuntime } from './workspaces'
import type { ManagedLifecyclePort } from '@/wake/ports'
import type {
  Assignment,
  AssignmentUnbindPayload,
  Caller,
  DeliverCancelPayload,
  DeliverEscalatePayload,
  DeliverEvidencePayload,
  DeliverId,
  DeliverReopenPayload,
  DeliverSettlePayload,
  DeliverSubmitPayload,
  ManagedCliHandle,
  MateEndPayload,
  MateId,
  OpId,
  RuntimeResetPayload,
  TrackId,
  TrackRetirePayload,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { authorizeControlWrite, authorizeMateUpdate, authorizeNonNoticeCaller } from '@/core/auth'
import { authorizeAndPrepareDecisionBatch } from '@/core/decisions'
import {
  computeTrackRetireBlockers,
  prepareDeliverEscalate,
  prepareDeliverEvidenceProvide,
  prepareDeliverEvidenceRequest,
  prepareDeliverReopen,
  prepareDeliverSettle,
  prepareDeliverSubmit,
  prepareDeliverWaiveRework,
  prepareDeliverWithdraw,
  validateMateEnd,
  validateTrackRetire,
} from '@/core/delivers'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { withStationLock } from '@/wake/dispatcher'
import {
  AssignmentUnbindResponse,
  DeliverCancelResponse,
  DeliverEscalateResponse,
  DeliverEvidenceResponse,
  DeliverReopenResponse,
  DeliverSettleResponse,
  DeliverSubmitResponse,
  Fault,
  Id as IdSchema,
  MateEndResponse,
  Nat,
  RuntimeResetResponse,
  Text,
  TrackRetireResponse,
} from '@/wire'

const decodeNat = Schema.decodeEffect(Nat)
const decodeId = Schema.decodeEffect(IdSchema)
const decodeText = Schema.decodeEffect(Text)

const releaseManagedHandleOrNotice = Effect.fn('daemon/delivers/releaseManagedHandleOrNotice')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly opId: OpId
  readonly handle: ManagedCliHandle
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  if (Option.isNone(input.lifecycleOpt))
    return { releasedHandle: false, cleanupFailedNoticeId: undefined } as const

  const exit = yield* Effect.exit(input.lifecycleOpt.value.release(input.handle))
  if (exit._tag === 'Success')
    return { releasedHandle: true, cleanupFailedNoticeId: undefined } as const

  const noticeId = yield* decodeId(`cleanup-failed-${input.mateId}-${input.opId}`).pipe(
    Effect.catch(() => decodeId(`cleanup-failed-${input.mateId}`)),
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const kind = yield* decodeText('cleanup_failed').pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const summary = yield* decodeText(
    `Managed handle cleanup failed for mate ${input.mateId}; close residual session manually.`,
  ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))
  const evidence = yield* decodeText(String(exit.cause)).pipe(
    Effect.catch(() => decodeText('release_failed')),
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  yield* input.ws.store.withWriteTx(
    Effect.gen(function* () {
      const inserted = yield* input.ws.store.insertNoticeIdempotent({
        noticeId,
        workspace: input.workspaceId,
        kind,
        summary,
        evidence,
      })
      if (!inserted.duplicate)
        yield* input.ws.store.invalidate(['notices'])
    }),
  )
  return { releasedHandle: false, cleanupFailedNoticeId: noticeId } as const
})

export const handleDeliverSubmit = Effect.fn('daemon/delivers/handleDeliverSubmit')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverSubmitPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      if (Option.isNone(caller) || caller.value._tag !== 'Mate') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'deliver.submit may only be invoked by the responsible Mate.',
        })
      }
      const callerMateId = caller.value.mateId
      const callerAssignment = yield* ws.store.getAssignment(callerMateId)
      yield* authorizeMateUpdate(caller, callerMateId, false, callerAssignment, Option.none())

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.submit',
        fingerprint: {
          caller: caller.value,
          deliverId: payload.deliverId,
          trackId: payload.trackId,
          to: payload.to,
          body: payload.body,
          evidence: payload.evidence,
          assumptions: payload.assumptions,
          reworkOf: payload.reworkOf ?? null,
        },
        responseSchema: DeliverSubmitResponse,
        execute: Effect.gen(function* () {
          const existingDeliver = yield* ws.store.getDeliver(payload.deliverId)
          const track = yield* ws.store.getTrack(payload.trackId)
          const trackDelivers = yield* ws.store.listDeliversByTrack(payload.trackId)
          const activeLease = yield* ws.store.getActiveLease()
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.submit',
            mateId: callerMateId,
            trackId: payload.trackId,
            caller,
            payload: {
              deliverId: payload.deliverId,
              to: payload.to,
              reworkOf: payload.reworkOf ?? null,
              assumptionsCount: payload.assumptions.length,
            },
          })
          const prepared = yield* prepareDeliverSubmit({
            workspaceId,
            caller,
            callerAssignment,
            deliverId: payload.deliverId,
            track,
            trackId: payload.trackId,
            to: payload.to,
            body: payload.body,
            evidence: payload.evidence,
            assumptions: payload.assumptions,
            reworkOf: payload.reworkOf,
            existingDeliver,
            trackDelivers,
            activeLeaseGen: activeLease,
            auditSeq: revision,
            at,
          })
          yield* ws.store.insertDeliver(prepared.deliver)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: payload.trackId })
          yield* ws.store.invalidate(
            prepared.wake !== undefined
              ? ['delivers', 'wakes', 'audit']
              : ['delivers', 'audit'],
          )
          return {
            deliver: prepared.deliver,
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

export const handleDeliverEvidence = Effect.fn('daemon/delivers/handleDeliverEvidence')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly deliverId: DeliverId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverEvidencePayload
}) {
  const { ws, workspaceId, deliverId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'deliver.evidence')

      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Deliver ${deliverId} not found.` })
      const deliver = deliverOpt.value
      if (payload._tag === 'Request' && resolvedCaller._tag === 'Mate') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Mate caller cannot request evidence on deliver ${deliverId}.`,
        })
      }
      if (payload._tag === 'Provide' && (resolvedCaller._tag !== 'Mate' || resolvedCaller.mateId !== deliver.mateId)) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Only responsible mate ${deliver.mateId} may provide evidence on deliver ${deliverId}.`,
        })
      }

      const ownerAssignment = yield* ws.store.getAssignment(deliver.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.evidence',
        fingerprint: {
          caller: resolvedCaller,
          deliverId,
          payload,
        },
        responseSchema: DeliverEvidenceResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.evidence',
            mateId: deliver.mateId,
            trackId: deliver.trackId,
            caller,
            payload: payload._tag === 'Request'
              ? { deliverId, action: payload._tag, quote: payload.quote ?? null }
              : { deliverId, action: payload._tag },
          })
          const prepared = payload._tag === 'Request'
            ? yield* prepareDeliverEvidenceRequest({
              workspaceId,
              caller,
              deliver,
              request: payload.request,
              quote: payload.quote,
              activeLeaseGen: activeLease,
              ownerAssignment,
              auditSeq: revision,
              at,
            })
            : yield* prepareDeliverEvidenceProvide({
              workspaceId,
              caller,
              callerAssignment,
              deliver,
              note: payload.note,
              evidence: payload.evidence,
              activeLeaseGen: activeLease,
              auditSeq: revision,
              at,
            })
          yield* ws.store.updateDeliver(prepared.deliver)
          yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: deliver.trackId })
          yield* ws.store.invalidate(['delivers', 'wakes', 'audit'])
          return {
            deliver: prepared.deliver,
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

export const handleDeliverEscalate = Effect.fn('daemon/delivers/handleDeliverEscalate')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly deliverId: DeliverId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverEscalatePayload
}) {
  const { ws, deliverId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.escalate',
        fingerprint: {
          caller: Option.getOrNull(caller),
          deliverId,
          note: payload.note ?? null,
        },
        responseSchema: DeliverEscalateResponse,
        execute: Effect.gen(function* () {
          const deliverOpt = yield* ws.store.getDeliver(deliverId)
          if (Option.isNone(deliverOpt))
            return yield* Fault.make({ code: 'NOT_FOUND', message: `Deliver ${deliverId} not found.` })
          const deliver = deliverOpt.value
          const at = yield* ws.store.nowMillis
          const updated = yield* prepareDeliverEscalate({
            caller,
            activeLeaseGen: activeLease,
            deliver,
            note: payload.note,
            at,
          })
          yield* ws.store.updateDeliver(updated)
          yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.escalate',
            mateId: deliver.mateId,
            trackId: deliver.trackId,
            caller,
            payload: { deliverId, note: payload.note ?? null },
          })
          yield* ws.store.invalidate(['delivers', 'wakes', 'audit'])
          return { deliver: updated, revision }
        }),
      })
    }),
  )
})

export const handleDeliverSettle = Effect.fn('daemon/delivers/handleDeliverSettle')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly deliverId: DeliverId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverSettlePayload
}) {
  const { ws, workspaceId, deliverId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'deliver.settle')

      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Deliver ${deliverId} not found.` })
      const deliver = deliverOpt.value
      if (resolvedCaller._tag === 'Mate' && resolvedCaller.mateId !== deliver.mateId) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Cross-mate deliver.settle rejected for mate ${resolvedCaller.mateId}.`,
        })
      }

      const ownerAssignment = yield* ws.store.getAssignment(deliver.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.settle',
        fingerprint: {
          caller: resolvedCaller,
          deliverId,
          verdict: payload.verdict,
          decisions: payload.decisions ?? [],
        },
        responseSchema: DeliverSettleResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const decisionsToRecord = (payload.decisions !== undefined && payload.decisions.length > 0)
            ? yield* authorizeAndPrepareDecisionBatch({
              caller,
              items: payload.decisions,
              callerAssignment,
              activeLeaseGen: activeLease,
              env: {
                getMate: ws.store.getMate,
                getTrack: ws.store.getTrack,
                getDecision: ws.store.getDecision,
              },
              at,
            })
            : []
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.settle',
            mateId: deliver.mateId,
            trackId: deliver.trackId,
            caller,
            payload: {
              deliverId,
              verdict: payload.verdict,
              decisionIds: Array.map(decisionsToRecord, d => d.decisionId),
            },
          })
          const prepared = yield* prepareDeliverSettle({
            workspaceId,
            caller,
            callerAssignment,
            activeLeaseGen: activeLease,
            deliver,
            verdict: payload.verdict,
            ownerAssignment,
            auditSeq: revision,
            at,
          })
          yield* ws.store.updateDeliver(prepared.deliver)
          yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          for (const decision of decisionsToRecord)
            yield* ws.store.insertDecision(decision)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: deliver.trackId })

          const topics: Array<import('@/storage/internal').ReactivityTopic> = ['delivers', 'wakes', 'audit']
          if (decisionsToRecord.length > 0)
            topics.push('decisions')
          yield* ws.store.invalidate(topics)
          return {
            deliver: prepared.deliver,
            decisions: [...decisionsToRecord],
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

export const handleDeliverCancel = Effect.fn('daemon/delivers/handleDeliverCancel')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly deliverId: DeliverId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverCancelPayload
}) {
  const { ws, deliverId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'deliver.cancel')

      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Deliver ${deliverId} not found.` })
      const deliver = deliverOpt.value
      if (resolvedCaller._tag === 'Mate' && resolvedCaller.mateId !== deliver.mateId) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Cross-mate deliver.cancel rejected for mate ${resolvedCaller.mateId}.`,
        })
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.cancel',
        fingerprint: {
          caller: resolvedCaller,
          deliverId,
          payload,
        },
        responseSchema: DeliverCancelResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const updated = payload._tag === 'Withdraw'
            ? yield* prepareDeliverWithdraw({
              caller,
              callerAssignment,
              activeLeaseGen: activeLease,
              deliver,
              reason: payload.reason,
              at,
            })
            : yield* prepareDeliverWaiveRework({
              caller,
              callerAssignment,
              activeLeaseGen: activeLease,
              deliver,
              trackDelivers: yield* ws.store.listDeliversByTrack(deliver.trackId),
              disposition: payload.disposition,
              quote: payload.quote,
              at,
            })
          yield* ws.store.updateDeliver(updated)
          yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.cancel',
            mateId: deliver.mateId,
            trackId: deliver.trackId,
            caller,
            payload: { deliverId, action: payload._tag },
          })
          yield* ws.store.invalidate(['delivers', 'wakes', 'audit'])
          return { deliver: updated, revision }
        }),
      })
    }),
  )
})

export const handleDeliverReopen = Effect.fn('daemon/delivers/handleDeliverReopen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly deliverId: DeliverId
  readonly caller: Option.Option<Caller>
  readonly payload: DeliverReopenPayload
}) {
  const { ws, deliverId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.reopen',
        fingerprint: {
          caller: Option.getOrNull(caller),
          deliverId,
          reason: payload.reason,
          quote: payload.quote ?? null,
        },
        responseSchema: DeliverReopenResponse,
        execute: Effect.gen(function* () {
          const deliverOpt = yield* ws.store.getDeliver(deliverId)
          if (Option.isNone(deliverOpt))
            return yield* Fault.make({ code: 'NOT_FOUND', message: `Deliver ${deliverId} not found.` })
          const deliver = deliverOpt.value
          const trackOpt = yield* ws.store.getTrack(deliver.trackId)
          if (Option.isNone(trackOpt) || trackOpt.value.status === 'retired') {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: `Cannot reopen deliver ${deliverId}: track ${deliver.trackId} is retired or missing.`,
            })
          }
          const mateOpt = yield* ws.store.getMate(deliver.mateId)
          if (Option.isNone(mateOpt) || mateOpt.value.status === 'ended') {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: `Cannot reopen deliver ${deliverId}: mate ${deliver.mateId} is ended or missing.`,
            })
          }
          const trackDelivers = yield* ws.store.listDeliversByTrack(deliver.trackId)
          const at = yield* ws.store.nowMillis
          const reopened = yield* prepareDeliverReopen({
            caller,
            activeLeaseGen: activeLease,
            deliver,
            trackDelivers,
            quote: payload.quote,
            at,
          })
          yield* ws.store.updateDeliver(reopened)
          yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          const revision = yield* ws.store.appendAudit({
            verb: 'deliver.reopen',
            mateId: deliver.mateId,
            trackId: deliver.trackId,
            caller,
            payload: { deliverId, reason: payload.reason, quote: payload.quote ?? null },
          })
          yield* ws.store.invalidate(['delivers', 'wakes', 'audit'])
          return { deliver: reopened, revision }
        }),
      })
    }),
  )
})

export const handleTrackRetireCheck = Effect.fn('daemon/delivers/handleTrackRetireCheck')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
}) {
  const { ws, trackId } = input
  return yield* ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const trackOpt = yield* ws.store.getTrack(trackId)
      if (Option.isNone(trackOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Track ${trackId} not found.` })
      const revision = yield* ws.store.getRevision()
      const openAsks = yield* ws.store.listOpenAsksByTrack(trackId)
      const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsByTrack(trackId)
      const openCoords = yield* ws.store.listOpenCoordsByTrack(trackId)
      const trackDelivers = yield* ws.store.listDeliversByTrack(trackId)
      const blockers = trackOpt.value.status === 'retired'
        ? ['track is already retired']
        : computeTrackRetireBlockers({
            openAsks,
            unresolvedFollowups,
            openCoords,
            trackDelivers,
          })
      return {
        trackId,
        canRetire: blockers.length === 0,
        revision,
        blockers,
      }
    }),
  )
})

export const handleTrackRetire = Effect.fn('daemon/delivers/handleTrackRetire')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
  readonly caller: Option.Option<Caller>
  readonly payload: TrackRetirePayload
}) {
  const { ws, trackId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'track.retire')

      const trackOpt = yield* ws.store.getTrack(trackId)
      if (Option.isNone(trackOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Track ${trackId} not found.` })
      if (resolvedCaller._tag === 'Mate' && resolvedCaller.mateId !== trackOpt.value.mateId) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Mate ${resolvedCaller.mateId} cannot retire track ${trackId} owned by ${trackOpt.value.mateId}.`,
        })
      }
      const ownerAssignment = yield* ws.store.getAssignment(trackOpt.value.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'track.retire',
        fingerprint: {
          caller: resolvedCaller,
          trackId,
          expectedRevision: payload.expectedRevision,
        },
        responseSchema: TrackRetireResponse,
        execute: Effect.gen(function* () {
          const currentRevision = yield* ws.store.getRevision()
          const openAsks = yield* ws.store.listOpenAsksByTrack(trackId)
          const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsByTrack(trackId)
          const openCoords = yield* ws.store.listOpenCoordsByTrack(trackId)
          const trackDelivers = yield* ws.store.listDeliversByTrack(trackId)

          const retiredTrack = yield* validateTrackRetire({
            caller,
            track: trackOpt,
            trackId,
            ownerAssignment,
            activeLeaseGen: activeLease,
            currentRevision,
            expectedRevision: payload.expectedRevision,
            openAsks,
            unresolvedFollowups,
            openCoords,
            trackDelivers,
          })

          yield* ws.store.retireTrackRow(trackId)
          const clearedCount = yield* ws.store.deleteObsoleteTrackWakes(trackId)
          const clearedWakes = yield* decodeNat(clearedCount).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          const revision = yield* ws.store.appendAudit({
            verb: 'track.retire',
            mateId: retiredTrack.mateId,
            trackId,
            caller,
            payload: {
              expectedRevision: payload.expectedRevision,
              clearedWakes,
            },
          })
          yield* ws.store.invalidate(['tracks', 'wakes', 'audit'])
          return { track: retiredTrack, clearedWakes, revision }
        }),
      })
    }),
  )
})

export const handleAssignmentUnbind = Effect.fn('daemon/delivers/handleAssignmentUnbind')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentUnbindPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt } = input
  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    reason: payload.reason,
  }

  const txResult = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        let freshHandle: ManagedCliHandle | undefined
        const response = yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'assignment.unbind',
          fingerprint,
          responseSchema: AssignmentUnbindResponse,
          execute: Effect.gen(function* () {
            const existingOpt = yield* ws.store.getAssignment(mateId)
            if (Option.isNone(existingOpt)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Mate ${mateId} has no assignment to unbind.`,
              })
            }
            const existing = existingOpt.value
            if (existing.state._tag === 'Unbound') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${mateId} assignment is already Unbound.`,
              })
            }
            const presence = yield* ws.presence.get(mateStationKey(mateId))
            if (existing.state._tag === 'Managed' && presence.status === 'busy') {
              return yield* Fault.make({
                code: 'CONFLICT',
                message: `Refusing to unbind busy managed mate ${mateId}; wait for idle.`,
              })
            }

            const managedHandle = existing.state._tag === 'Managed'
              ? existing.state.handle
              : undefined
            const at = yield* ws.store.nowMillis
            const unbound: Assignment = {
              mateId,
              generation: existing.generation,
              state: { _tag: 'Unbound', reason: payload.reason },
              updatedAt: at,
            }
            yield* ws.store.upsertAssignment(unbound)
            yield* ws.store.deleteWakesByMateAndGen(mateId, existing.generation)
            const revision = yield* ws.store.appendAudit({
              verb: 'assignment.unbind',
              mateId,
              caller,
              payload: { generation: existing.generation, reason: payload.reason },
            })
            yield* ws.store.invalidate(['assignments', 'wakes', 'audit'])
            if (managedHandle !== undefined) {
              yield* ws.store.afterCommit(
                Effect.sync(() => {
                  freshHandle = managedHandle
                }),
              )
            }
            return {
              assignment: unbound,
              releasedHandle: false,
              revision,
            }
          }),
        })
        return {
          response,
          getFreshHandle: () => freshHandle,
        } as const
      }),
    ),
  )

  const handleToRelease = txResult.getFreshHandle()
  if (handleToRelease === undefined)
    return txResult.response

  const releaseResult = yield* releaseManagedHandleOrNotice({
    ws,
    workspaceId,
    mateId,
    opId: payload.opId,
    handle: handleToRelease,
    lifecycleOpt,
  })
  return {
    ...txResult.response,
    releasedHandle: releaseResult.releasedHandle,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }
})

export const handleMateEnd = Effect.fn('daemon/delivers/handleMateEnd')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: MateEndPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt } = input
  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    reason: payload.reason,
  }

  const txResult = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        let freshHandle: ManagedCliHandle | undefined
        const response = yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'mate.end',
          fingerprint,
          responseSchema: MateEndResponse,
          execute: Effect.gen(function* () {
            const mateOpt = yield* ws.store.getMate(mateId)
            const activeTrack = yield* ws.store.getActiveTrackByMate(mateId)
            const openAsks = yield* ws.store.listOpenAsksForMate(mateId)
            const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsForMate(mateId)
            const openCoords = yield* ws.store.listOpenCoordsForMate(mateId)
            const mateDelivers = yield* ws.store.listDeliversByMate(mateId)

            const endedMate = yield* validateMateEnd({
              caller,
              activeLeaseGen: activeLease,
              mate: mateOpt,
              mateId,
              activeTrack,
              openAsks,
              unresolvedFollowups,
              openCoords,
              mateDelivers,
            })

            const existingAssign = yield* ws.store.getAssignment(mateId)
            let managedHandle: ManagedCliHandle | undefined
            if (Option.isSome(existingAssign) && existingAssign.value.state._tag !== 'Unbound') {
              if (existingAssign.value.state._tag === 'Managed') {
                const presence = yield* ws.presence.get(mateStationKey(mateId))
                if (presence.status === 'busy') {
                  return yield* Fault.make({
                    code: 'CONFLICT',
                    message: `Refusing to end busy managed mate ${mateId}; wait for idle.`,
                  })
                }
                managedHandle = existingAssign.value.state.handle
              }
              const at = yield* ws.store.nowMillis
              yield* ws.store.upsertAssignment({
                mateId,
                generation: existingAssign.value.generation,
                state: { _tag: 'Unbound', reason: payload.reason },
                updatedAt: at,
              })
            }

            yield* ws.store.updateMate(endedMate)
            yield* ws.store.deleteWakesByMate(mateId)
            const revision = yield* ws.store.appendAudit({
              verb: 'mate.end',
              mateId,
              caller,
              payload: { reason: payload.reason },
            })
            yield* ws.store.invalidate([
              'mates',
              'assignments',
              'wakes',
              'audit',
            ])
            if (managedHandle !== undefined) {
              yield* ws.store.afterCommit(
                Effect.sync(() => {
                  freshHandle = managedHandle
                }),
              )
            }
            return {
              mate: endedMate,
              releasedHandle: false,
              revision,
            }
          }),
        })
        return {
          response,
          getFreshHandle: () => freshHandle,
        } as const
      }),
    ),
  )

  const handleToRelease = txResult.getFreshHandle()
  if (handleToRelease === undefined)
    return txResult.response

  const releaseResult = yield* releaseManagedHandleOrNotice({
    ws,
    workspaceId,
    mateId,
    opId: payload.opId,
    handle: handleToRelease,
    lifecycleOpt,
  })
  return {
    ...txResult.response,
    releasedHandle: releaseResult.releasedHandle,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }
})

export const handleRuntimeReset = Effect.fn('daemon/delivers/handleRuntimeReset')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: RuntimeResetPayload
}) {
  const { ws, caller, payload } = input
  return yield* withStationLock(
    ws.stationLocks,
    firstmateStationKey(),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'runtime.reset',
          fingerprint: {
            caller: Option.getOrNull(caller),
          },
          responseSchema: RuntimeResetResponse,
          execute: Effect.gen(function* () {
            const clearedLease = yield* ws.store.deleteLease()
            const { clearedQueuedCount, preservedUnknownChecks } = yield* ws.store.deleteNormalQueuedWakes()
            const clearedQueuedWakes = yield* decodeNat(clearedQueuedCount).pipe(
              Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
            )
            const revision = yield* ws.store.appendAudit({
              verb: 'runtime.reset',
              caller,
              payload: {
                clearedLease,
                clearedQueuedWakes,
                preservedUnknownCheckIds: Array.map(preservedUnknownChecks, w => w.wakeId),
              },
            })
            yield* ws.store.invalidate(['leases', 'wakes', 'audit'])
            return {
              clearedLease,
              clearedQueuedWakes,
              preservedUnknownChecks,
              revision,
            }
          }),
        })
      }),
    ),
  )
})
