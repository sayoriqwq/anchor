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
  DeliverSettlePayload,
  DeliverSubmitPayload,
  ManagedCliHandle,
  MateEndPayload,
  MateId,
  OpId,
  TrackId,
  TrackRetirePayload,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { authorizeControlWrite } from '@/core/auth'
import { authorizeAndPrepareDecisionBatch } from '@/core/decisions'
import {
  prepareDeliverEscalate,
  prepareDeliverEvidenceProvide,
  prepareDeliverEvidenceRequest,
  prepareDeliverSettle,
  prepareDeliverSubmit,
  prepareDeliverWaiveRework,
  prepareDeliverWithdraw,
  validateMateEnd,
  validateTrackRetire,
} from '@/core/delivers'
import { mateStationKey } from '@/core/keys'
import { withStationLock } from '@/wake/dispatcher'
import {
  AssignmentUnbindResponse,
  DeliverCancelResponse,
  DeliverEscalateResponse,
  DeliverEvidenceResponse,
  DeliverSettleResponse,
  DeliverSubmitResponse,
  Fault,
  Id as IdSchema,
  MateEndResponse,
  Nat,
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
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const fingerprint = {
        caller: Option.getOrNull(caller),
        deliverId: payload.deliverId,
        trackId: payload.trackId,
        to: payload.to,
        body: payload.body,
        evidence: payload.evidence,
        assumptions: payload.assumptions,
        reworkOf: payload.reworkOf ?? null,
      }
      if (Option.isNone(caller) || caller.value._tag !== 'Mate') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'deliver.submit may only be invoked by the responsible Mate.',
        })
      }
      const callerMateId = caller.value.mateId
      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.submit',
        fingerprint,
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
      if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'deliver.evidence requires explicit caller identity.',
        })
      }
      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Deliver ${deliverId} not found.`,
        })
      }
      const deliver = deliverOpt.value
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const ownerAssignment = yield* ws.store.getAssignment(deliver.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.evidence',
        fingerprint: {
          caller: caller.value,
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
            payload: { deliverId, action: payload._tag },
          })
          const prepared = payload._tag === 'Request'
            ? yield* prepareDeliverEvidenceRequest({
              workspaceId,
              caller,
              deliver,
              request: payload.request,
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
          if (payload._tag === 'Request')
            yield* ws.store.deleteQueuedWakesByCauseDeliver(deliverId)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: deliver.trackId })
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
          if (Option.isNone(deliverOpt)) {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Deliver ${deliverId} not found.`,
            })
          }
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
      if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'deliver.settle requires explicit caller identity.',
        })
      }
      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Deliver ${deliverId} not found.`,
        })
      }
      const deliver = deliverOpt.value
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const ownerAssignment = yield* ws.store.getAssignment(deliver.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.settle',
        fingerprint: {
          caller: caller.value,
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
      if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'deliver.cancel requires explicit caller identity.',
        })
      }
      const deliverOpt = yield* ws.store.getDeliver(deliverId)
      if (Option.isNone(deliverOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Deliver ${deliverId} not found.`,
        })
      }
      const deliver = deliverOpt.value
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'deliver.cancel',
        fingerprint: {
          caller: caller.value,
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
          if (payload._tag === 'Withdraw')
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

export const handleTrackRetire = Effect.fn('daemon/delivers/handleTrackRetire')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
  readonly caller: Option.Option<Caller>
  readonly payload: TrackRetirePayload
}) {
  const { ws, trackId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const trackOpt = yield* ws.store.getTrack(trackId)
      const activeLease = yield* ws.store.getActiveLease()
      const ownerAssignment = Option.isSome(trackOpt)
        ? yield* ws.store.getAssignment(trackOpt.value.mateId)
        : Option.none()
      const fingerprint = {
        caller: Option.getOrNull(caller),
        trackId,
        expectedRevision: payload.expectedRevision,
      }
      const cached = yield* ws.store.lookupOperation({
        opId: payload.opId,
        verb: 'track.retire',
        fingerprint,
        responseSchema: TrackRetireResponse,
      })
      if (Option.isSome(cached)) {
        // Still enforce caller auth before returning cached receipt
        if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly')
          return yield* Fault.make({ code: 'FORBIDDEN', message: 'track.retire requires explicit caller.' })
        if (caller.value._tag === 'Firstmate' || caller.value._tag === 'Board')
          yield* authorizeControlWrite(caller, activeLease)
        return cached.value
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'track.retire',
        fingerprint,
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
          const clearedCount = yield* ws.store.deleteWakesByTrack(trackId)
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

  let handleToRelease: ManagedCliHandle | undefined
  let cachedHit: AssignmentUnbindResponse | undefined

  const committed = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)
        const cached = yield* ws.store.lookupOperation({
          opId: payload.opId,
          verb: 'assignment.unbind',
          fingerprint,
          responseSchema: AssignmentUnbindResponse,
        })
        if (Option.isSome(cached)) {
          cachedHit = cached.value
          return undefined
        }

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
        if (existing.state._tag === 'Managed')
          handleToRelease = existing.state.handle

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
        return { assignment: unbound, revision } as const
      }),
    ),
  )

  if (cachedHit !== undefined)
    return cachedHit

  const releaseResult = handleToRelease !== undefined
    ? yield* releaseManagedHandleOrNotice({
      ws,
      workspaceId,
      mateId,
      opId: payload.opId,
      handle: handleToRelease,
      lifecycleOpt,
    })
    : { releasedHandle: false, cleanupFailedNoticeId: undefined }

  const response: AssignmentUnbindResponse = {
    assignment: committed!.assignment,
    releasedHandle: releaseResult.releasedHandle,
    revision: committed!.revision,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }

  yield* ws.store.withWriteTx(
    ws.store.runIdempotent({
      opId: payload.opId,
      verb: 'assignment.unbind',
      fingerprint,
      responseSchema: AssignmentUnbindResponse,
      execute: Effect.succeed(response),
    }),
  )

  return response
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

  let handleToRelease: ManagedCliHandle | undefined
  let cachedHit: MateEndResponse | undefined

  const committed = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)
        const cached = yield* ws.store.lookupOperation({
          opId: payload.opId,
          verb: 'mate.end',
          fingerprint,
          responseSchema: MateEndResponse,
        })
        if (Option.isSome(cached)) {
          cachedHit = cached.value
          return undefined
        }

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
        if (Option.isSome(existingAssign) && existingAssign.value.state._tag !== 'Unbound') {
          if (existingAssign.value.state._tag === 'Managed')
            handleToRelease = existingAssign.value.state.handle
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
        return { mate: endedMate, revision } as const
      }),
    ),
  )

  if (cachedHit !== undefined)
    return cachedHit

  const releaseResult = handleToRelease !== undefined
    ? yield* releaseManagedHandleOrNotice({
      ws,
      workspaceId,
      mateId,
      opId: payload.opId,
      handle: handleToRelease,
      lifecycleOpt,
    })
    : { releasedHandle: false, cleanupFailedNoticeId: undefined }

  const response: MateEndResponse = {
    mate: committed!.mate,
    releasedHandle: releaseResult.releasedHandle,
    revision: committed!.revision,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }

  yield* ws.store.withWriteTx(
    ws.store.runIdempotent({
      opId: payload.opId,
      verb: 'mate.end',
      fingerprint,
      responseSchema: MateEndResponse,
      execute: Effect.succeed(response),
    }),
  )

  return response
})
