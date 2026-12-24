import type { WorkspaceRuntime } from './workspaces'
import type {
  Caller,
  DeliverCancelPayload,
  DeliverEscalatePayload,
  DeliverEvidencePayload,
  DeliverId,
  DeliverReopenPayload,
  DeliverSettlePayload,
  DeliverSubmitPayload,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option } from 'effect'
import { authorizeControlWrite, authorizeMateUpdate, authorizeNonNoticeCaller } from '@/core/auth'
import { authorizeAndPrepareDecisionBatch } from '@/core/decisions'
import {
  prepareDeliverEscalate,
  prepareDeliverEvidenceProvide,
  prepareDeliverEvidenceRequest,
  prepareDeliverReopen,
  prepareDeliverSettle,
  prepareDeliverSubmit,
  prepareDeliverWaiveRework,
  prepareDeliverWithdraw,
} from '@/core/delivers'
import {
  DeliverCancelResponse,
  DeliverEscalateResponse,
  DeliverEvidenceResponse,
  DeliverReopenResponse,
  DeliverSettleResponse,
  DeliverSubmitResponse,
  Fault,
} from '@/wire'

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
