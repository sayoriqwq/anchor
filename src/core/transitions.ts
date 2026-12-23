import type {
  Assignment,
  AssignmentState,
  AssignmentTarget,
  AuditSeq,
  Decision,
  Id,
  ManagedCliHandle,
  Nat,
  Pending,
  Track,
  TrackId,
  WakeJob,
  WorkspaceId,
} from '@/wire'
import { Effect, Option, Schema } from 'effect'
import { Fault, Generation, Text, WakeId } from '@/wire'
import { buildContextPack } from './context-pack'

const decodeGeneration = Schema.decodeEffect(Generation)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeText = Schema.decodeEffect(Text)

interface AssignmentTransitionContext {
  readonly workspaceId: WorkspaceId
  readonly track: Track
  readonly auditSeq: AuditSeq
  readonly updatedAt: Nat
  readonly instruction: Text
  readonly decisions: ReadonlyArray<Decision>
  readonly pendings: ReadonlyArray<Pending>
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

export function prepareTrackOpen(input: {
  readonly trackId: TrackId
  readonly title: Text
  readonly standing: boolean
  readonly summary?: Text | undefined
  readonly existing: Option.Option<Track>
}): Effect.Effect<Track, Fault> {
  if (Option.isSome(input.existing)) {
    return Effect.fail(
      Fault.make({
        code: 'CONFLICT',
        message: `Track ${input.trackId} already exists.`,
      }),
    )
  }
  const track: Track = input.summary !== undefined
    ? {
        trackId: input.trackId,
        title: input.title,
        standing: input.standing,
        status: 'active',
        summary: input.summary,
      }
    : {
        trackId: input.trackId,
        title: input.title,
        standing: input.standing,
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
  readonly track: Option.Option<Track>
  readonly trackId: TrackId
  readonly existingAssignment: Option.Option<Assignment>
  readonly conflictingSessionOwner: Option.Option<Assignment>
}) {
  if (Option.isNone(input.track)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Track ${input.trackId} not found.`,
    })
  }
  if (input.track.value.status === 'retired') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Track ${input.trackId} is retired and cannot be dispatched.`,
    })
  }
  if (Option.isSome(input.existingAssignment) && input.existingAssignment.value.state._tag !== 'Unbound') {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Track ${input.trackId} already has active generation ${input.existingAssignment.value.generation}; use assignment.handover instead.`,
    })
  }
  if (
    Option.isSome(input.conflictingSessionOwner)
    && input.conflictingSessionOwner.value.trackId !== input.trackId
  ) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Host session is already bound to active track ${input.conflictingSessionOwner.value.trackId}.`,
    })
  }
  return input.track.value
})

export const buildDispatchTransition = Effect.fn('core/transitions/buildDispatchTransition')(function* (
  input: AssignmentTransitionContext & {
    readonly handle: ManagedCliHandle
    readonly preset?: Id | undefined
  },
) {
  const generation = yield* auditSeqToGeneration(input.auditSeq)
  const wakeId = yield* wakeIdFromAuditSeq(input.auditSeq)
  const state: AssignmentState = input.preset !== undefined
    ? {
        _tag: 'Managed',
        handle: input.handle,
        preset: input.preset,
      }
    : {
        _tag: 'Managed',
        handle: input.handle,
      }
  const assignment: Assignment = {
    trackId: input.track.trackId,
    generation,
    state,
    updatedAt: input.updatedAt,
  }
  const built = yield* buildContextPack({
    workspaceId: input.workspaceId,
    track: input.track,
    generation,
    instruction: input.instruction,
    decisions: input.decisions,
    pendings: input.pendings,
  })
  const wake: WakeJob = {
    wakeId,
    target: { _tag: 'Mate', trackId: input.track.trackId, generation },
    cause: { _tag: 'Boot', auditSeq: input.auditSeq },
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

export const validateHandoverPreconditions = Effect.fn('core/transitions/validateHandoverPreconditions')(function* (input: {
  readonly track: Option.Option<Track>
  readonly trackId: TrackId
  readonly expectedGeneration: Generation
  readonly existingAssignment: Option.Option<Assignment>
  readonly conflictingSessionOwner: Option.Option<Assignment>
}) {
  if (Option.isNone(input.track)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Track ${input.trackId} not found.`,
    })
  }
  if (input.track.value.status === 'retired') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Track ${input.trackId} is retired and cannot hand over.`,
    })
  }
  if (Option.isNone(input.existingAssignment)) {
    return yield* Fault.make({
      code: 'NOT_FOUND',
      message: `Track ${input.trackId} has no existing assignment to hand over.`,
    })
  }
  if (input.existingAssignment.value.generation !== input.expectedGeneration) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Expected generation ${input.expectedGeneration}, but current generation for ${input.trackId} is ${input.existingAssignment.value.generation}.`,
    })
  }
  if (
    Option.isSome(input.conflictingSessionOwner)
    && input.conflictingSessionOwner.value.trackId !== input.trackId
  ) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Target host session is already bound to active track ${input.conflictingSessionOwner.value.trackId}.`,
    })
  }
  return {
    track: input.track.value,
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
    trackId: input.track.trackId,
    generation,
    state: input.target,
    updatedAt: input.updatedAt,
  }

  const built = yield* buildContextPack({
    workspaceId: input.workspaceId,
    track: input.track,
    generation,
    instruction: input.instruction,
    decisions: input.decisions,
    pendings: input.pendings,
    handoverNotes,
  })

  const wake: WakeJob = {
    wakeId,
    target: { _tag: 'Mate', trackId: input.track.trackId, generation },
    cause: { _tag: 'Boot', auditSeq: input.auditSeq },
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
