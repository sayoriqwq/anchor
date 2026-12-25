import type {
  Ask,
  Assignment,
  AuditSeq,
  Caller,
  Coordination,
  Deliver,
  DeliverId,
  DeliverRecipient,
  DeliverVerdict,
  EntryVia,
  Followup,
  Generation,
  Mate,
  MateId,
  Nat,
  Text,
  Track,
  TrackId,
  WakeJob,
  WakeTarget,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { Fault, Text as TextSchema, WakeId } from '@/wire'
import { authorizeControlWrite, authorizeMateUpdate } from './auth'
import { deriveActiveReworks } from './projections'

const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeText = Schema.decodeEffect(TextSchema)

function toWakeId(seq: AuditSeq): Effect.Effect<WakeId, Fault> {
  return decodeWakeId(`wake-${seq}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid wakeId: ${err.message}` })),
  )
}

function callbackHint(workspaceId: WorkspaceId, target: WakeTarget, trackId?: TrackId | undefined): string {
  if (target._tag === 'Firstmate')
    return `-w ${workspaceId} --lease-gen ${target.leaseGen}`
  return trackId !== undefined
    ? `-w ${workspaceId} --mate ${target.mateId} --gen ${target.generation} --track ${trackId}`
    : `-w ${workspaceId} --mate ${target.mateId} --gen ${target.generation}`
}

export const prepareDeliverSubmit = Effect.fn('core/delivers/prepareDeliverSubmit')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly callerAssignment: Option.Option<Assignment>
  readonly deliverId: DeliverId
  readonly track: Option.Option<Track>
  readonly trackId: TrackId
  readonly to: DeliverRecipient
  readonly body: Text
  readonly evidence: ReadonlyArray<Text>
  readonly assumptions: ReadonlyArray<Text>
  readonly reworkOf?: DeliverId | undefined
  readonly existingDeliver: Option.Option<Deliver>
  readonly trackDelivers: ReadonlyArray<Deliver>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag !== 'Mate') {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'deliver.submit may only be invoked by the responsible Mate.',
    })
  }
  const mateId = input.caller.value.mateId
  yield* authorizeMateUpdate(input.caller, mateId, false, input.callerAssignment, Option.none())

  if (Option.isSome(input.existingDeliver)) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Deliver ${input.deliverId} already exists.`,
    })
  }
  if (Option.isNone(input.track)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Track ${input.trackId} not found.`,
    })
  }
  if (input.track.value.status === 'retired') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Track ${input.trackId} is retired and cannot accept delivers.`,
    })
  }
  if (input.track.value.mateId !== mateId) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: `Mate ${mateId} does not own track ${input.trackId} (owner: ${input.track.value.mateId}).`,
    })
  }

  if (input.reworkOf !== undefined) {
    const parent = Array.findFirst(input.trackDelivers, d => d.deliverId === input.reworkOf)
    if (Option.isNone(parent)) {
      return yield* Fault.make({
        code: 'NOT_FOUND',
        message: `Rework target ${input.reworkOf} does not exist on track ${input.trackId}.`,
      })
    }
    if (parent.value.state._tag !== 'Rejected') {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Deliver ${input.reworkOf} is ${parent.value.state._tag}, not Rejected; cannot rework.`,
      })
    }
    if (parent.value.state.waived !== undefined) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Deliver ${input.reworkOf} rework was already waived by user.`,
      })
    }
    const existingSuccessor = Array.findFirst(
      input.trackDelivers,
      d => d.reworkOf === input.reworkOf && d.state._tag !== 'Cancelled',
    )
    if (Option.isSome(existingSuccessor)) {
      return yield* Fault.make({
        code: 'CONFLICT',
        message: `Deliver ${input.reworkOf} already has non-cancelled rework successor ${existingSuccessor.value.deliverId}.`,
      })
    }
  }

  const deliver: Deliver = {
    deliverId: input.deliverId,
    trackId: input.trackId,
    mateId,
    to: input.to,
    body: input.body,
    evidence: [...input.evidence],
    assumptions: [...input.assumptions],
    progression: [],
    state: { _tag: 'Open', currentTurn: input.to },
    createdAt: input.at,
    updatedAt: input.at,
    ...(input.reworkOf !== undefined
      ? { reworkOf: input.reworkOf }
      : {}),
  }

  let wake: WakeJob | undefined
  if (input.to === 'firstmate' && Option.isSome(input.activeLeaseGen)) {
    const wakeTarget: WakeTarget = { _tag: 'Firstmate', leaseGen: input.activeLeaseGen.value }
    const wakeId = yield* toWakeId(input.auditSeq)
    const lines = [
      callbackHint(input.workspaceId, wakeTarget),
      `[Context-Only · Mate Deliver Submitted (${deliver.deliverId} on ${deliver.trackId})]`,
      `From Mate: ${mateId}${deliver.reworkOf !== undefined
        ? ` (rework of ${deliver.reworkOf})`
        : ''}`,
      deliver.body,
    ]
    const message = yield* decodeText(Array.join(lines, '\n')).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    wake = {
      wakeId,
      target: wakeTarget,
      cause: { _tag: 'DeliverSubmit', deliverId: deliver.deliverId, auditSeq: input.auditSeq },
      authority: 'context-only',
      message,
      urgent: false,
      status: { _tag: 'Queued' },
    }
  }

  return { deliver, wake } as const
})

function isUserAcceptanceBound(deliver: Deliver): boolean {
  return deliver.to === 'user'
    || (deliver.state._tag === 'Open' && deliver.state.currentTurn === 'user')
    || Array.some(
      deliver.progression,
      e => e._tag === 'EscalatedToUser' || (e._tag === 'EvidenceRequested' && e.returnTo === 'user'),
    )
}

export const prepareDeliverEvidenceRequest = Effect.fn('core/delivers/prepareDeliverEvidenceRequest')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly deliver: Deliver
  readonly request: Text
  readonly quote?: Text | undefined
  readonly activeLeaseGen: Option.Option<Generation>
  readonly ownerAssignment: Option.Option<Assignment>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (Option.isNone(input.caller)) {
    return yield* Fault.make({ code: 'FORBIDDEN', message: 'deliver.evidence request requires explicit caller.' })
  }
  const caller = input.caller.value
  if (caller._tag !== 'Board' && caller._tag !== 'Firstmate') {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: `Caller ${caller._tag} cannot request evidence on deliver ${input.deliver.deliverId}.`,
    })
  }
  yield* authorizeControlWrite(input.caller, input.activeLeaseGen)

  if (input.deliver.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is ${input.deliver.state._tag} and cannot request evidence.`,
    })
  }
  if (input.deliver.state.currentTurn === 'mate') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is already waiting on Mate evidence.`,
    })
  }

  const userBound = isUserAcceptanceBound(input.deliver)
  const via: EntryVia = caller._tag === 'Board'
    ? 'board'
    : 'firstmate'
  if (caller._tag === 'Firstmate' && userBound && input.quote === undefined) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'Firstmate proxying a user evidence request on a user-bound deliver requires verbatim user quote.',
    })
  }
  const by: DeliverRecipient = caller._tag === 'Board' || userBound
    ? 'user'
    : 'firstmate'
  const returnTo: DeliverRecipient = by

  const updated: Deliver = {
    ...input.deliver,
    progression: [
      ...input.deliver.progression,
      {
        _tag: 'EvidenceRequested',
        by,
        via,
        request: input.request,
        returnTo,
        at: input.at,
      },
    ],
    state: { _tag: 'Open', currentTurn: 'mate' },
    updatedAt: input.at,
  }

  let wake: WakeJob | undefined
  if (Option.isSome(input.ownerAssignment) && input.ownerAssignment.value.state._tag !== 'Unbound') {
    const wakeTarget: WakeTarget = {
      _tag: 'Mate',
      mateId: input.deliver.mateId,
      generation: input.ownerAssignment.value.generation,
    }
    const wakeId = yield* toWakeId(input.auditSeq)
    const lines = [
      callbackHint(input.workspaceId, wakeTarget, input.deliver.trackId),
      `Deliver Evidence Requested (${input.deliver.deliverId}, by: ${by}, via: ${via})`,
      input.request,
      ...(input.quote !== undefined
        ? [`[User Quote]: ${input.quote}`]
        : []),
    ]
    const message = yield* decodeText(Array.join(lines, '\n')).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    wake = {
      wakeId,
      target: wakeTarget,
      cause: { _tag: 'DeliverEvidence', deliverId: input.deliver.deliverId, auditSeq: input.auditSeq },
      authority: (via === 'board' || input.quote !== undefined)
        ? 'has-user-quote'
        : 'context-only',
      message,
      urgent: false,
      status: { _tag: 'Queued' },
    }
  }

  return { deliver: updated, wake } as const
})

export const prepareDeliverEvidenceProvide = Effect.fn('core/delivers/prepareDeliverEvidenceProvide')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly callerAssignment: Option.Option<Assignment>
  readonly deliver: Deliver
  readonly note: Text
  readonly evidence: ReadonlyArray<Text>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag !== 'Mate') {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'Only the responsible Mate may provide evidence on a deliver.',
    })
  }
  if (input.caller.value.mateId !== input.deliver.mateId) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: `Cross-mate deliver.evidence provide rejected for mate ${input.caller.value.mateId}.`,
    })
  }
  yield* authorizeMateUpdate(input.caller, input.deliver.mateId, false, input.callerAssignment, Option.none())

  if (input.deliver.state._tag !== 'Open' || input.deliver.state.currentTurn !== 'mate') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is not currently waiting on Mate evidence.`,
    })
  }

  let returnTo: DeliverRecipient = input.deliver.to
  for (let i = input.deliver.progression.length - 1; i >= 0; i--) {
    const entry = input.deliver.progression[i]
    if (entry !== undefined && entry._tag === 'EvidenceRequested') {
      returnTo = entry.returnTo
      break
    }
  }

  const updated: Deliver = {
    ...input.deliver,
    evidence: [
      ...input.deliver.evidence,
      ...input.evidence,
    ],
    progression: [
      ...input.deliver.progression,
      {
        _tag: 'EvidenceProvided',
        note: input.note,
        evidence: [...input.evidence],
        returnedTo: returnTo,
        at: input.at,
      },
    ],
    state: { _tag: 'Open', currentTurn: returnTo },
    updatedAt: input.at,
  }

  let wake: WakeJob | undefined
  if (returnTo === 'firstmate' && Option.isSome(input.activeLeaseGen)) {
    const wakeTarget: WakeTarget = { _tag: 'Firstmate', leaseGen: input.activeLeaseGen.value }
    const wakeId = yield* toWakeId(input.auditSeq)
    const lines = [
      callbackHint(input.workspaceId, wakeTarget),
      `[Context-Only · Mate Provided Evidence (${input.deliver.deliverId})]`,
      input.note,
    ]
    const message = yield* decodeText(Array.join(lines, '\n')).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    wake = {
      wakeId,
      target: wakeTarget,
      cause: { _tag: 'DeliverEvidence', deliverId: input.deliver.deliverId, auditSeq: input.auditSeq },
      authority: 'context-only',
      message,
      urgent: false,
      status: { _tag: 'Queued' },
    }
  }

  return { deliver: updated, wake } as const
})

export const prepareDeliverEscalate = Effect.fn('core/delivers/prepareDeliverEscalate')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly deliver: Deliver
  readonly note?: Text | undefined
  readonly at: Nat
}) {
  yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  if (input.deliver.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is ${input.deliver.state._tag} and cannot be escalated.`,
    })
  }
  if (input.deliver.state.currentTurn !== 'firstmate') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is currently waiting on ${input.deliver.state.currentTurn}, not firstmate.`,
    })
  }
  const updated: Deliver = {
    ...input.deliver,
    progression: [
      ...input.deliver.progression,
      {
        _tag: 'EscalatedToUser',
        at: input.at,
        ...(input.note !== undefined
          ? { note: input.note }
          : {}),
      },
    ],
    state: { _tag: 'Open', currentTurn: 'user' },
    updatedAt: input.at,
  }
  return updated
})

export const prepareDeliverSettle = Effect.fn('core/delivers/prepareDeliverSettle')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly callerAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly deliver: Deliver
  readonly verdict: DeliverVerdict
  readonly ownerAssignment: Option.Option<Assignment>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag === 'NoticeOnly') {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'deliver.settle requires Board, active Firstmate, or responsible Mate caller.',
    })
  }
  const caller = input.caller.value
  let via: EntryVia
  if (caller._tag === 'Board') {
    via = 'board'
  }
  else if (caller._tag === 'Firstmate') {
    yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
    via = 'firstmate'
  }
  else {
    if (caller.mateId !== input.deliver.mateId) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Cross-mate deliver.settle rejected for mate ${caller.mateId}.`,
      })
    }
    yield* authorizeMateUpdate(input.caller, input.deliver.mateId, false, input.callerAssignment, Option.none())
    via = 'mate'
  }

  if (input.deliver.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is already ${input.deliver.state._tag}.`,
    })
  }

  let updated: Deliver
  let wake: WakeJob | undefined

  if (input.verdict._tag === 'Accept') {
    if (via !== 'board' && input.verdict.quote === undefined) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: 'Proxy Accept via Firstmate or Mate requires verbatim user quote proving user judgment.',
      })
    }
    updated = {
      ...input.deliver,
      state: {
        _tag: 'Accepted',
        judgedBy: 'user',
        via,
        settledAt: input.at,
        ...(input.verdict.quote !== undefined
          ? { quote: input.verdict.quote }
          : {}),
        ...(input.verdict.note !== undefined
          ? { note: input.verdict.note }
          : {}),
      },
      updatedAt: input.at,
    }
  }
  else {
    const userBound = isUserAcceptanceBound(input.deliver)
    if (userBound && input.verdict.judgedBy !== 'user') {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: 'Deliver submitted or escalated for user acceptance may only be rejected with judgedBy="user".',
      })
    }
    if (via === 'mate' && input.verdict.judgedBy !== 'user') {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: 'Mate caller cannot reject with judgedBy="firstmate".',
      })
    }
    if (input.verdict.judgedBy === 'user' && via !== 'board' && input.verdict.quote === undefined) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: 'Proxy user Reject via Firstmate or Mate requires verbatim user quote.',
      })
    }
    updated = {
      ...input.deliver,
      state: {
        _tag: 'Rejected',
        judgedBy: input.verdict.judgedBy,
        via,
        reason: input.verdict.reason,
        settledAt: input.at,
        ...(input.verdict.quote !== undefined
          ? { quote: input.verdict.quote }
          : {}),
      },
      updatedAt: input.at,
    }

    if (via !== 'mate' && Option.isSome(input.ownerAssignment) && input.ownerAssignment.value.state._tag !== 'Unbound') {
      const wakeTarget: WakeTarget = {
        _tag: 'Mate',
        mateId: input.deliver.mateId,
        generation: input.ownerAssignment.value.generation,
      }
      const wakeId = yield* toWakeId(input.auditSeq)
      const lines: Array<string> = [
        callbackHint(input.workspaceId, wakeTarget, input.deliver.trackId),
        `Deliver Rejected — Rework Required (${input.deliver.deliverId}, judgedBy: ${input.verdict.judgedBy}, via: ${via})`,
        `Reason: ${input.verdict.reason}`,
      ]
      if (input.verdict.quote !== undefined)
        lines.push(`[User Quote]`, `"${input.verdict.quote}"`)
      lines.push(`Resubmit with reworkOf=${input.deliver.deliverId}.`)
      const message = yield* decodeText(Array.join(lines, '\n')).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
      )
      wake = {
        wakeId,
        target: wakeTarget,
        cause: { _tag: 'DeliverSettle', deliverId: input.deliver.deliverId, auditSeq: input.auditSeq },
        authority: (via === 'board' || input.verdict.quote !== undefined)
          ? 'has-user-quote'
          : 'context-only',
        message,
        urgent: false,
        status: { _tag: 'Queued' },
      }
    }
  }

  return { deliver: updated, wake } as const
})

export const prepareDeliverWithdraw = Effect.fn('core/delivers/prepareDeliverWithdraw')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly callerAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly deliver: Deliver
  readonly reason: Text
  readonly at: Nat
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag === 'NoticeOnly') {
    return yield* Fault.make({ code: 'FORBIDDEN', message: 'deliver.cancel requires explicit caller identity.' })
  }
  const caller = input.caller.value
  if (caller._tag === 'Board' || caller._tag === 'Firstmate') {
    yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  }
  else {
    if (caller.mateId !== input.deliver.mateId) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Cross-mate deliver withdraw rejected for mate ${caller.mateId}.`,
      })
    }
    yield* authorizeMateUpdate(input.caller, input.deliver.mateId, false, input.callerAssignment, Option.none())
  }

  if (input.deliver.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is ${input.deliver.state._tag}; only Open delivers can be withdrawn.`,
    })
  }
  const updated: Deliver = {
    ...input.deliver,
    state: {
      _tag: 'Cancelled',
      reason: input.reason,
      cancelledAt: input.at,
    },
    updatedAt: input.at,
  }
  return updated
})

export const prepareDeliverWaiveRework = Effect.fn('core/delivers/prepareDeliverWaiveRework')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly callerAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly deliver: Deliver
  readonly trackDelivers: ReadonlyArray<Deliver>
  readonly disposition: Text
  readonly quote?: Text | undefined
  readonly at: Nat
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag === 'NoticeOnly') {
    return yield* Fault.make({ code: 'FORBIDDEN', message: 'waive_rework requires explicit caller identity.' })
  }
  const caller = input.caller.value
  let via: EntryVia
  if (caller._tag === 'Board') {
    via = 'board'
  }
  else if (caller._tag === 'Firstmate') {
    yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
    via = 'firstmate'
  }
  else {
    if (caller.mateId !== input.deliver.mateId)
      return yield* Fault.make({ code: 'FORBIDDEN', message: `Cross-mate waive_rework rejected for ${caller.mateId}.` })
    yield* authorizeMateUpdate(input.caller, input.deliver.mateId, false, input.callerAssignment, Option.none())
    via = 'mate'
  }

  if (via !== 'board' && input.quote === undefined) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'Proxy waive_rework via Firstmate or Mate requires verbatim user quote.',
    })
  }
  if (input.deliver.state._tag !== 'Rejected') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is ${input.deliver.state._tag}; only Rejected delivers have rework to waive.`,
    })
  }
  if (input.deliver.state.waived !== undefined) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} rework was already waived.`,
    })
  }
  const activeSuccessor = Array.findFirst(
    input.trackDelivers,
    d => d.reworkOf === input.deliver.deliverId && d.state._tag !== 'Cancelled',
  )
  if (Option.isSome(activeSuccessor)) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Cannot waive ancestor deliver ${input.deliver.deliverId}: active rework successor ${activeSuccessor.value.deliverId} already exists.`,
    })
  }

  const updated: Deliver = {
    ...input.deliver,
    state: {
      ...input.deliver.state,
      waived: {
        disposition: input.disposition,
        via,
        waivedAt: input.at,
        ...(input.quote !== undefined
          ? { quote: input.quote }
          : {}),
      },
    },
    updatedAt: input.at,
  }
  return updated
})

export const prepareDeliverReopen = Effect.fn('core/delivers/prepareDeliverReopen')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly deliver: Deliver
  readonly trackDelivers: ReadonlyArray<Deliver>
  readonly quote?: Text | undefined
  readonly at: Nat
}) {
  yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  if (input.deliver.state._tag !== 'Accepted' && input.deliver.state._tag !== 'Rejected') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Deliver ${input.deliver.deliverId} is ${input.deliver.state._tag}; only Accepted or Rejected delivers can be reopened.`,
    })
  }
  const activeSuccessor = Array.findFirst(
    input.trackDelivers,
    d => d.reworkOf === input.deliver.deliverId && d.state._tag !== 'Cancelled',
  )
  if (Option.isSome(activeSuccessor)) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Cannot reopen ancestor deliver ${input.deliver.deliverId}: active rework successor ${activeSuccessor.value.deliverId} already exists.`,
    })
  }
  if (
    Option.isSome(input.caller)
    && input.caller.value._tag === 'Firstmate'
    && input.deliver.state.judgedBy === 'user'
    && input.quote === undefined
  ) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: 'Firstmate reopening a user-judged deliver requires verbatim user quote.',
    })
  }
  const nextTurn = isUserAcceptanceBound(input.deliver)
    ? ('user' as const)
    : ('firstmate' as const)
  const reopened: Deliver = {
    ...input.deliver,
    state: { _tag: 'Open', currentTurn: nextTurn },
    updatedAt: input.at,
  }
  return reopened
})

export function computeTrackRetireBlockers(input: {
  readonly openAsks: ReadonlyArray<Ask>
  readonly unresolvedFollowups: ReadonlyArray<Followup>
  readonly openCoords: ReadonlyArray<Coordination>
  readonly trackDelivers: ReadonlyArray<Deliver>
}): Array<string> {
  const blockers: Array<string> = []
  if (input.openAsks.length > 0)
    blockers.push(`open asks: ${Array.join(Array.map(input.openAsks, a => a.askId), ', ')}`)
  if (input.unresolvedFollowups.length > 0)
    blockers.push(`unresolved followups: ${Array.join(Array.map(input.unresolvedFollowups, f => f.followupId), ', ')}`)
  if (input.openCoords.length > 0)
    blockers.push(`open coords: ${Array.join(Array.map(input.openCoords, c => c.coordId), ', ')}`)
  const openDelivers = Array.filter(input.trackDelivers, d => d.state._tag === 'Open')
  if (openDelivers.length > 0)
    blockers.push(`open delivers: ${Array.join(Array.map(openDelivers, d => d.deliverId), ', ')}`)
  const activeReworks = deriveActiveReworks(input.trackDelivers)
  if (activeReworks.length > 0)
    blockers.push(`active reworks: ${Array.join(Array.map(activeReworks, d => d.deliverId), ', ')}`)
  return blockers
}

export const validateTrackRetire = Effect.fn('core/delivers/validateTrackRetire')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly track: Option.Option<Track>
  readonly trackId: TrackId
  readonly ownerAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly currentRevision: Nat
  readonly expectedRevision: Nat
  readonly openAsks: ReadonlyArray<Ask>
  readonly unresolvedFollowups: ReadonlyArray<Followup>
  readonly openCoords: ReadonlyArray<Coordination>
  readonly trackDelivers: ReadonlyArray<Deliver>
}) {
  if (Option.isNone(input.caller) || input.caller.value._tag === 'NoticeOnly') {
    return yield* Fault.make({ code: 'FORBIDDEN', message: 'track.retire requires explicit caller identity.' })
  }
  if (Option.isNone(input.track)) {
    return yield* Fault.make({ code: 'NOT_FOUND', message: `Track ${input.trackId} not found.` })
  }
  const track = input.track.value
  const caller = input.caller.value
  if (caller._tag === 'Board' || caller._tag === 'Firstmate') {
    yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  }
  else {
    if (caller.mateId !== track.mateId) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Mate ${caller.mateId} cannot retire track ${track.trackId} owned by ${track.mateId}.`,
      })
    }
    yield* authorizeMateUpdate(input.caller, track.mateId, false, input.ownerAssignment, Option.none())
  }

  if (track.status === 'retired') {
    return yield* Fault.make({ code: 'INVALID_STATE', message: `Track ${track.trackId} is already retired.` })
  }
  if (input.currentRevision !== input.expectedRevision) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Track retire revision conflict: expected ${input.expectedRevision}, current is ${input.currentRevision}; re-export decisions snapshot and retry.`,
    })
  }

  const blockers = computeTrackRetireBlockers({
    openAsks: input.openAsks,
    unresolvedFollowups: input.unresolvedFollowups,
    openCoords: input.openCoords,
    trackDelivers: input.trackDelivers,
  })

  if (blockers.length > 0) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Cannot retire track ${track.trackId} with unresolved obligations (${Array.join(blockers, '; ')}).`,
    })
  }

  const retired: Track = {
    ...track,
    status: 'retired',
  }
  return retired
})

export const validateMateEnd = Effect.fn('core/delivers/validateMateEnd')(function* (input: {
  readonly caller: Option.Option<Caller>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly mate: Option.Option<Mate>
  readonly mateId: MateId
  readonly activeTrack: Option.Option<Track>
  readonly openAsks: ReadonlyArray<Ask>
  readonly unresolvedFollowups: ReadonlyArray<Followup>
  readonly openCoords: ReadonlyArray<Coordination>
  readonly mateDelivers: ReadonlyArray<Deliver>
}) {
  yield* authorizeControlWrite(input.caller, input.activeLeaseGen)
  if (Option.isNone(input.mate)) {
    return yield* Fault.make({ code: 'NOT_FOUND', message: `Mate ${input.mateId} not found.` })
  }
  if (input.mate.value.status === 'ended') {
    return yield* Fault.make({ code: 'INVALID_STATE', message: `Mate ${input.mateId} has already ended.` })
  }

  const blockers: Array<string> = []
  if (Option.isSome(input.activeTrack))
    blockers.push(`active track: ${input.activeTrack.value.trackId}`)
  if (input.openAsks.length > 0)
    blockers.push(`open asks: ${Array.join(Array.map(input.openAsks, a => a.askId), ', ')}`)
  if (input.unresolvedFollowups.length > 0)
    blockers.push(`unresolved followups: ${Array.join(Array.map(input.unresolvedFollowups, f => f.followupId), ', ')}`)
  if (input.openCoords.length > 0)
    blockers.push(`open coords: ${Array.join(Array.map(input.openCoords, c => c.coordId), ', ')}`)
  const openDelivers = Array.filter(input.mateDelivers, d => d.state._tag === 'Open')
  if (openDelivers.length > 0)
    blockers.push(`open delivers: ${Array.join(Array.map(openDelivers, d => d.deliverId), ', ')}`)
  const activeReworks = deriveActiveReworks(input.mateDelivers)
  if (activeReworks.length > 0)
    blockers.push(`active reworks: ${Array.join(Array.map(activeReworks, d => d.deliverId), ', ')}`)

  if (blockers.length > 0) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Cannot end mate ${input.mateId} with unresolved obligations (${Array.join(blockers, '; ')}).`,
    })
  }

  const ended: Mate = {
    ...input.mate.value,
    status: 'ended',
  }
  return ended
})
