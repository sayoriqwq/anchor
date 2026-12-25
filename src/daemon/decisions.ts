import type { WorkspaceRuntime } from './workspaces'
import type { Caller, DecisionRecordPayload, MateId, TrackId, WorkspaceId } from '@/wire'
import { Array, Effect, Option } from 'effect'
import { authorizeControlWrite, authorizeMateUpdate } from '@/core/auth'
import { authorizeAndPrepareDecisionBatch } from '@/core/decisions'
import { deriveActiveDecisions } from '@/core/projections'
import { DecisionRecordResponse, Fault } from '@/wire'

export const handleDecisionRecord = Effect.fn('daemon/decisions/handleDecisionRecord')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: DecisionRecordPayload
}) {
  const { ws, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()

      if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly') {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: 'decision.record requires explicit caller identity.',
        })
      }
      if (caller.value._tag === 'Board' || caller.value._tag === 'Firstmate')
        yield* authorizeControlWrite(caller, activeLease)
      else
        yield* authorizeMateUpdate(caller, caller.value.mateId, false, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'decision.record',
        fingerprint: {
          caller: caller.value,
          items: payload.items,
        },
        responseSchema: DecisionRecordResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const prepared = yield* authorizeAndPrepareDecisionBatch({
            caller,
            items: payload.items,
            callerAssignment,
            activeLeaseGen: activeLease,
            env: {
              getMate: ws.store.getMate,
              getTrack: ws.store.getTrack,
              getDecision: ws.store.getDecision,
            },
            at,
          })
          for (const decision of prepared)
            yield* ws.store.insertDecision(decision)
          const first = prepared[0]
          const revision = yield* ws.store.appendAudit({
            verb: 'decision.record',
            mateId: first?.mateId,
            trackId: first?.trackId,
            caller,
            payload: { decisions: prepared },
          })
          yield* ws.store.invalidate(['decisions', 'audit'])
          return {
            decisions: [...prepared],
            revision,
          }
        }),
      })
    }),
  )
})

export const handleDecisionList = Effect.fn('daemon/decisions/handleDecisionList')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly trackId?: TrackId | undefined
  readonly mateId?: MateId | undefined
  readonly includeSuperseded?: boolean | undefined
  readonly heavyOnly?: boolean | undefined
}) {
  return yield* input.ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const revision = yield* input.ws.store.getRevision()
      const all = yield* input.ws.store.listDecisions({
        trackId: input.trackId,
        mateId: input.mateId,
      })
      const base = input.includeSuperseded === true
        ? all
        : deriveActiveDecisions(all)
      const filtered = input.heavyOnly === true
        ? Array.filter(base, d => d.heavy)
        : base
      return {
        workspaceId: input.workspaceId,
        revision,
        decisions: filtered,
      }
    }),
  )
})

export const handleDecisionExport = Effect.fn('daemon/decisions/handleDecisionExport')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly trackId?: TrackId | undefined
}) {
  return yield* input.ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const revision = yield* input.ws.store.getRevision()
      const allDecisions = yield* input.ws.store.listDecisions({
        trackId: input.trackId,
      })
      const activeDecisions = deriveActiveDecisions(allDecisions)
      return {
        workspaceId: input.workspaceId,
        revision,
        activeDecisions,
        allDecisions,
        ...(input.trackId !== undefined
          ? { trackId: input.trackId }
          : {}),
      }
    }),
  )
})

export const handleAuditList = Effect.fn('daemon/decisions/handleAuditList')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly afterSeq?: number | undefined
  readonly limit?: number | undefined
  readonly mateId?: MateId | undefined
  readonly trackId?: TrackId | undefined
  readonly order?: 'asc' | 'desc' | undefined
}) {
  return yield* input.ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const revision = yield* input.ws.store.getRevision()
      const entries = yield* input.ws.store.listAuditPaginated({
        afterSeq: input.afterSeq,
        limit: input.limit,
        mateId: input.mateId,
        trackId: input.trackId,
        order: input.order,
      })
      const last = entries[entries.length - 1]
      return {
        workspaceId: input.workspaceId,
        revision,
        entries,
        ...(last !== undefined
          ? { nextAfterSeq: last.seq }
          : {}),
      }
    }),
  )
})
