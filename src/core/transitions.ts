import type {
  Ask,
  Assignment,
  AssignmentTarget,
  AuditSeq,
  ContextPack,
  Coordination,
  Decision,
  Deliver,
  Followup,
  Mate,
  MateContinuity,
  MateId,
  Nat,
  Track,
  TrackId,
  WakeAuthority,
  WakeJob,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { Fault, Generation, Text, WakeId } from '@/wire'
import { buildContextPack } from './context-pack'

const decodeGeneration = Schema.decodeEffect(Generation)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeText = Schema.decodeEffect(Text)

function bootWakeAuthority(pack: ContextPack): WakeAuthority {
  return pack.unresolvedFollowups.length > 0
    || Array.some(pack.heavyDecisions, d => d._tag === 'Full')
    ? 'has-user-quote'
    : 'context-only'
}

interface AssignmentTransitionContext {
  readonly workspaceId: WorkspaceId
  readonly mate: Mate
  readonly activeTrack?: Track | undefined
  readonly auditSeq: AuditSeq
  readonly updatedAt: Nat
  readonly instruction: Text
  readonly decisions: ReadonlyArray<Decision>
  readonly openAsks?: ReadonlyArray<Ask> | undefined
  readonly unresolvedFollowups?: ReadonlyArray<Followup> | undefined
  readonly openCoords?: ReadonlyArray<Coordination> | undefined
  readonly openDelivers?: ReadonlyArray<Deliver> | undefined
  readonly reworkObligations?: ReadonlyArray<Deliver> | undefined
  readonly askQuestionById?: ReadonlyMap<string, Text> | undefined
}

function auditSeqToGeneration(seq: AuditSeq): Effect.Effect<Generation, Fault> {
  return decodeGeneration(seq).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid generation from audit seq: ${err.message}` })),
  )
}

function wakeIdFromAuditSeq(seq: AuditSeq): Effect.Effect<WakeId, Fault> {
  return decodeWakeId(`wake-${seq}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid wakeId from audit seq: ${err.message}` })),
  )
}

export function prepareMateCreate(input: {
  readonly mateId: MateId
  readonly mandate: Text
  readonly standing: boolean
  readonly continuity?: MateContinuity | undefined
  readonly existing: Option.Option<Mate>
}): Effect.Effect<Mate, Fault> {
  if (Option.isSome(input.existing)) {
    return Effect.fail(
      Fault.make({
        code: 'CONFLICT',
        message: `Mate ${input.mateId} already exists.`,
      }),
    )
  }
  const mate: Mate = input.continuity !== undefined
    ? {
        mateId: input.mateId,
        mandate: input.mandate,
        standing: input.standing,
        status: 'active',
        continuity: input.continuity,
      }
    : {
        mateId: input.mateId,
        mandate: input.mandate,
        standing: input.standing,
        status: 'active',
      }
  return Effect.succeed(mate)
}

export function prepareMateUpdate(input: {
  readonly mateId: MateId
  readonly existing: Option.Option<Mate>
  readonly mandate?: Text | undefined
  readonly standing?: boolean | undefined
  readonly continuity?: MateContinuity | undefined
}): Effect.Effect<Mate, Fault> {
  if (Option.isNone(input.existing)) {
    return Effect.fail(
      Fault.make({
        code: 'NOT_FOUND',
        message: `Mate ${input.mateId} not found.`,
      }),
    )
  }
  const current = input.existing.value
  if (current.status === 'ended') {
    return Effect.fail(
      Fault.make({
        code: 'INVALID_STATE',
        message: `Mate ${input.mateId} has ended and cannot be updated.`,
      }),
    )
  }
  if (input.mandate === undefined && input.standing === undefined && input.continuity === undefined) {
    return Effect.fail(
      Fault.make({
        code: 'INVALID_STATE',
        message: 'mate.update requires at least one field (mandate, standing, or continuity).',
      }),
    )
  }
  const nextContinuity = input.continuity ?? current.continuity
  const updated: Mate = nextContinuity !== undefined
    ? {
        mateId: current.mateId,
        mandate: input.mandate ?? current.mandate,
        standing: input.standing ?? current.standing,
        status: current.status,
        continuity: nextContinuity,
      }
    : {
        mateId: current.mateId,
        mandate: input.mandate ?? current.mandate,
        standing: input.standing ?? current.standing,
        status: current.status,
      }
  return Effect.succeed(updated)
}

export function prepareTrackOpen(input: {
  readonly trackId: TrackId
  readonly title: Text
  readonly mate: Mate
  readonly summary?: Text | undefined
  readonly existingTrack: Option.Option<Track>
  readonly mateActiveTrack: Option.Option<Track>
}): Effect.Effect<Track, Fault> {
  if (input.mate.status === 'ended') {
    return Effect.fail(
      Fault.make({
        code: 'INVALID_STATE',
        message: `Mate ${input.mate.mateId} has ended and cannot accept a new track.`,
      }),
    )
  }
  if (Option.isSome(input.existingTrack)) {
    return Effect.fail(
      Fault.make({
        code: 'CONFLICT',
        message: `Track ${input.trackId} already exists.`,
      }),
    )
  }
  if (Option.isSome(input.mateActiveTrack)) {
    return Effect.fail(
      Fault.make({
        code: 'CONFLICT',
        message: `Mate ${input.mate.mateId} already has active track ${input.mateActiveTrack.value.trackId}; retire it first or assign another Mate.`,
      }),
    )
  }
  const track: Track = input.summary !== undefined
    ? {
        trackId: input.trackId,
        mateId: input.mate.mateId,
        title: input.title,
        status: 'active',
        summary: input.summary,
      }
    : {
        trackId: input.trackId,
        mateId: input.mate.mateId,
        title: input.title,
        status: 'active',
      }
  return Effect.succeed(track)
}

export function prepareTrackSummary(input: {
  readonly track: Option.Option<Track>
  readonly trackId: TrackId
  readonly summary: Text
}): Effect.Effect<Track, Fault> {
  if (Option.isNone(input.track)) {
    return Effect.fail(
      Fault.make({
        code: 'NOT_FOUND',
        message: `Track ${input.trackId} not found.`,
      }),
    )
  }
  if (input.track.value.status === 'retired') {
    return Effect.fail(
      Fault.make({
        code: 'INVALID_STATE',
        message: `Track ${input.trackId} is retired and cannot be updated.`,
      }),
    )
  }
  return Effect.succeed({
    ...input.track.value,
    summary: input.summary,
  })
}

export const validateDispatchPreconditions = Effect.fn('core/transitions/validateDispatchPreconditions')(function* (input: {
  readonly mate: Option.Option<Mate>
  readonly mateId: MateId
  readonly existingAssignment: Option.Option<Assignment>
  readonly conflictingSessionOwner: Option.Option<Assignment>
}) {
  if (Option.isNone(input.mate)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Mate ${input.mateId} not found.`,
    })
  }
  if (input.mate.value.status === 'ended') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Mate ${input.mateId} has ended and cannot be dispatched.`,
    })
  }
  if (Option.isSome(input.existingAssignment) && input.existingAssignment.value.state._tag !== 'Unbound') {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Mate ${input.mateId} already has active generation ${input.existingAssignment.value.generation}; use assignment.handover instead.`,
    })
  }
  if (
    Option.isSome(input.conflictingSessionOwner)
    && input.conflictingSessionOwner.value.mateId !== input.mateId
  ) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Host session is already bound to active mate ${input.conflictingSessionOwner.value.mateId}.`,
    })
  }
  return input.mate.value
})

export const buildDispatchTransition = Effect.fn('core/transitions/buildDispatchTransition')(function* (
  input: AssignmentTransitionContext & {
    readonly target: AssignmentTarget
  },
) {
  const generation = yield* auditSeqToGeneration(input.auditSeq)
  const wakeId = yield* wakeIdFromAuditSeq(input.auditSeq)
  const assignment: Assignment = {
    mateId: input.mate.mateId,
    generation,
    state: input.target,
    updatedAt: input.updatedAt,
  }
  const built = yield* buildContextPack({
    workspaceId: input.workspaceId,
    mate: input.mate,
    track: input.activeTrack,
    generation,
    instruction: input.instruction,
    decisions: input.decisions,
    openAsks: input.openAsks,
    unresolvedFollowups: input.unresolvedFollowups,
    openCoords: input.openCoords,
    openDelivers: input.openDelivers,
    reworkObligations: input.reworkObligations,
    askQuestionById: input.askQuestionById,
  })
  const wake: WakeJob = {
    wakeId,
    target: { _tag: 'Mate', mateId: input.mate.mateId, generation },
    cause: { _tag: 'Boot', auditSeq: input.auditSeq },
    authority: bootWakeAuthority(built.contextPack),
    message: built.message,
    urgent: false,
    status: { _tag: 'Queued' },
  }
  return {
    assignment,
    contextPack: built.contextPack,
    wake,
  } as const
})

export const buildAttachTransition = Effect.fn('core/transitions/buildAttachTransition')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly mate: Mate
  readonly activeTrack?: Track | undefined
  readonly auditSeq: AuditSeq
  readonly updatedAt: Nat
  readonly binding: import('@/wire').HostBinding
  readonly instruction?: Text | undefined
  readonly decisions: ReadonlyArray<Decision>
  readonly openAsks?: ReadonlyArray<Ask> | undefined
  readonly unresolvedFollowups?: ReadonlyArray<Followup> | undefined
  readonly openCoords?: ReadonlyArray<Coordination> | undefined
  readonly openDelivers?: ReadonlyArray<Deliver> | undefined
  readonly reworkObligations?: ReadonlyArray<Deliver> | undefined
  readonly askQuestionById?: ReadonlyMap<string, Text> | undefined
}) {
  const generation = yield* auditSeqToGeneration(input.auditSeq)
  const assignment: Assignment = {
    mateId: input.mate.mateId,
    generation,
    state: { _tag: 'Companion', binding: input.binding },
    updatedAt: input.updatedAt,
  }
  const hintRaw = input.activeTrack !== undefined
    ? `-w ${input.workspaceId} --mate ${input.mate.mateId} --gen ${generation} --track ${input.activeTrack.trackId}`
    : `-w ${input.workspaceId} --mate ${input.mate.mateId} --gen ${generation}`
  const callbackHint = yield* decodeText(hintRaw).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  if (input.instruction === undefined) {
    return {
      assignment,
      callbackHint,
      contextPack: undefined,
      wake: undefined,
    } as const
  }

  const wakeId = yield* wakeIdFromAuditSeq(input.auditSeq)
  const built = yield* buildContextPack({
    workspaceId: input.workspaceId,
    mate: input.mate,
    track: input.activeTrack,
    generation,
    instruction: input.instruction,
    decisions: input.decisions,
    openAsks: input.openAsks,
    unresolvedFollowups: input.unresolvedFollowups,
    openCoords: input.openCoords,
    openDelivers: input.openDelivers,
    reworkObligations: input.reworkObligations,
    askQuestionById: input.askQuestionById,
  })
  const wake: WakeJob = {
    wakeId,
    target: { _tag: 'Mate', mateId: input.mate.mateId, generation },
    cause: { _tag: 'Boot', auditSeq: input.auditSeq },
    authority: bootWakeAuthority(built.contextPack),
    message: built.message,
    urgent: false,
    status: { _tag: 'Queued' },
  }
  return {
    assignment,
    callbackHint,
    contextPack: built.contextPack,
    wake,
  } as const
})

export const validateHandoverPreconditions = Effect.fn('core/transitions/validateHandoverPreconditions')(function* (input: {
  readonly mate: Option.Option<Mate>
  readonly mateId: MateId
  readonly expectedGeneration: Generation
  readonly existingAssignment: Option.Option<Assignment>
  readonly conflictingSessionOwner: Option.Option<Assignment>
}) {
  if (Option.isNone(input.mate)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Mate ${input.mateId} not found.`,
    })
  }
  if (input.mate.value.status === 'ended') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Mate ${input.mateId} has ended and cannot hand over.`,
    })
  }
  if (Option.isNone(input.existingAssignment)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Mate ${input.mateId} has no existing assignment to hand over.`,
    })
  }
  if (input.existingAssignment.value.generation !== input.expectedGeneration) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Expected generation ${input.expectedGeneration}, but current generation for ${input.mateId} is ${input.existingAssignment.value.generation}.`,
    })
  }
  if (
    Option.isSome(input.conflictingSessionOwner)
    && input.conflictingSessionOwner.value.mateId !== input.mateId
  ) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Target host session is already bound to active mate ${input.conflictingSessionOwner.value.mateId}.`,
    })
  }
  return {
    mate: input.mate.value,
    previousAssignment: input.existingAssignment.value,
  } as const
})

export interface WakeWithHandoverNotes {
  readonly wake: WakeJob
  readonly handoverNotes: ReadonlyArray<Text>
}

export const buildHandoverTransition = Effect.fn('core/transitions/buildHandoverTransition')(function* (
  input: AssignmentTransitionContext & {
    readonly previousGeneration: Generation
    readonly previousWakes: ReadonlyArray<WakeWithHandoverNotes>
    readonly target: AssignmentTarget
  },
) {
  const generation = yield* auditSeqToGeneration(input.auditSeq)
  const wakeId = yield* wakeIdFromAuditSeq(input.auditSeq)
  const handoverNotes: Array<Text> = []
  const seenNotes = new Set<string>()

  const pushUniqueNote = (note: Text) => {
    if (!seenNotes.has(note)) {
      seenNotes.add(note)
      handoverNotes.push(note)
    }
  }

  for (const entry of input.previousWakes) {
    const prevWake = entry.wake
    if (
      prevWake.target._tag !== 'Mate'
      || prevWake.target.generation !== input.previousGeneration
    ) {
      continue
    }

    for (const carried of entry.handoverNotes)
      pushUniqueNote(carried)

    if (prevWake.status._tag === 'Sending' || prevWake.status._tag === 'UnknownCheck') {
      const reasonPart = prevWake.status._tag === 'UnknownCheck'
        ? ` (${prevWake.status.reason})`
        : ' (in-flight Sending before handover)'
      const note = yield* decodeText(
        `Previous generation g${input.previousGeneration} left unconfirmed wake ${prevWake.wakeId} [${prevWake.status._tag}]${reasonPart}; inspect workspace state before acting and do not assume one-shot external approvals.`,
      ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))
      pushUniqueNote(note)
    }
  }

  const assignment: Assignment = {
    mateId: input.mate.mateId,
    generation,
    state: input.target,
    updatedAt: input.updatedAt,
  }

  const built = yield* buildContextPack({
    workspaceId: input.workspaceId,
    mate: input.mate,
    track: input.activeTrack,
    generation,
    instruction: input.instruction,
    decisions: input.decisions,
    openAsks: input.openAsks,
    unresolvedFollowups: input.unresolvedFollowups,
    openCoords: input.openCoords,
    openDelivers: input.openDelivers,
    reworkObligations: input.reworkObligations,
    askQuestionById: input.askQuestionById,
    handoverNotes,
  })

  const wake: WakeJob = {
    wakeId,
    target: { _tag: 'Mate', mateId: input.mate.mateId, generation },
    cause: { _tag: 'Boot', auditSeq: input.auditSeq },
    authority: bootWakeAuthority(built.contextPack),
    message: built.message,
    urgent: false,
    status: { _tag: 'Queued' },
  }

  return {
    assignment,
    contextPack: built.contextPack,
    wake,
    handoverNotes,
  } as const
})
