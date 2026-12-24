import type {
  Assignment,
  Caller,
  Decision,
  DecisionDraft,
  DecisionId,
  Generation,
  Mate,
  MateId,
  Nat,
  Track,
  TrackId,
} from '@/wire'
import { Effect, Option } from 'effect'
import { Fault } from '@/wire'
import { authorizeControlWrite, authorizeMateUpdate } from './auth'

export interface DecisionLookupEnv {
  readonly getMate: (mateId: MateId) => Effect.Effect<Option.Option<Mate>, Fault>
  readonly getTrack: (trackId: TrackId) => Effect.Effect<Option.Option<Track>, Fault>
  readonly getDecision: (decisionId: DecisionId) => Effect.Effect<Option.Option<Decision>, Fault>
}

export const authorizeAndPrepareDecisionBatch = Effect.fn('core/decisions/authorizeAndPrepareDecisionBatch')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly items: ReadonlyArray<DecisionDraft>
  readonly callerAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly env: DecisionLookupEnv
  readonly at: Nat
}) {
  if (Option.isNone(input.caller)) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'decision.record requires explicit caller identity.',
    })
  }
  const caller = input.caller.value
  if (caller._tag === 'NoticeOnly') {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'NoticeOnly caller cannot record decisions.',
    })
  }
  if (caller._tag === 'Firstmate' || caller._tag === 'Board')
    yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  else
    yield* authorizeMateUpdate(input.caller, caller.mateId, false, input.callerAssignment, input.activeLeaseGen)

  const created = new Map<DecisionId, Decision>()
  const out: Array<Decision> = []

  for (const draft of input.items) {
    if (created.has(draft.decisionId)) {
      return yield* Fault.make({
        code: 'CONFLICT',
        message: `Duplicate decisionId ${draft.decisionId} within the same batch.`,
      })
    }
    const existing = yield* input.env.getDecision(draft.decisionId)
    if (Option.isSome(existing)) {
      return yield* Fault.make({
        code: 'CONFLICT',
        message: `Decision ${draft.decisionId} already exists.`,
      })
    }

    let resolvedMateId = draft.mateId
    if (draft.trackId !== undefined) {
      const trackOpt = yield* input.env.getTrack(draft.trackId)
      if (Option.isNone(trackOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Track ${draft.trackId} not found.`,
        })
      }
      if (trackOpt.value.status === 'retired') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Track ${draft.trackId} is retired and cannot accept new decisions.`,
        })
      }
      if (resolvedMateId !== undefined && resolvedMateId !== trackOpt.value.mateId) {
        return yield* Fault.make({
          code: 'CONFLICT',
          message: `Decision ${draft.decisionId} mateId ${resolvedMateId} does not match track ${draft.trackId} owner ${trackOpt.value.mateId}.`,
        })
      }
      resolvedMateId = trackOpt.value.mateId
    }
    else if (resolvedMateId !== undefined) {
      const mateOpt = yield* input.env.getMate(resolvedMateId)
      if (Option.isNone(mateOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Mate ${resolvedMateId} not found.`,
        })
      }
      if (mateOpt.value.status === 'ended') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Mate ${resolvedMateId} has ended and cannot accept new decisions.`,
        })
      }
    }

    if (caller._tag === 'Mate') {
      if (resolvedMateId !== caller.mateId) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Mate ${caller.mateId} may only record decisions scoped to itself or its own track.`,
        })
      }
    }

    if (draft.supersedes !== undefined) {
      if (draft.supersedes === draft.decisionId) {
        return yield* Fault.make({
          code: 'CONFLICT',
          message: `Decision ${draft.decisionId} cannot supersede itself.`,
        })
      }
      const inBatch = created.get(draft.supersedes)
      const targetOpt = inBatch !== undefined
        ? Option.some(inBatch)
        : yield* input.env.getDecision(draft.supersedes)
      if (Option.isNone(targetOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Superseded decision ${draft.supersedes} not found.`,
        })
      }
      const target = targetOpt.value
      if (target.trackId !== draft.trackId) {
        return yield* Fault.make({
          code: 'CONFLICT',
          message: `Cross-track supersede rejected: ${draft.decisionId} (track=${draft.trackId ?? 'none'}) cannot supersede ${target.decisionId} (track=${target.trackId ?? 'none'}).`,
        })
      }
      if (draft.trackId === undefined && target.mateId !== resolvedMateId) {
        return yield* Fault.make({
          code: 'CONFLICT',
          message: `Cross-scope supersede rejected: ${draft.decisionId} (mate=${resolvedMateId ?? 'workspace'}) cannot supersede ${target.decisionId} (mate=${target.mateId ?? 'workspace'}).`,
        })
      }
    }

    const decision: Decision = {
      decisionId: draft.decisionId,
      quote: draft.quote,
      heavy: draft.heavy,
      at: input.at,
      ...(draft.trackId !== undefined
        ? { trackId: draft.trackId }
        : {}),
      ...(resolvedMateId !== undefined
        ? { mateId: resolvedMateId }
        : {}),
      ...(draft.note !== undefined
        ? { note: draft.note }
        : {}),
      ...(draft.supersedes !== undefined
        ? { supersedes: draft.supersedes }
        : {}),
    }
    created.set(decision.decisionId, decision)
    out.push(decision)
  }

  return out
})
