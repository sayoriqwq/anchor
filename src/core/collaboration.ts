import type {
  Ask,
  AskId,
  AskOption,
  Assignment,
  AuditSeq,
  Caller,
  CoordId,
  Coordination,
  EntryVia,
  Followup,
  FollowupDraft,
  Generation,
  Id,
  MateId,
  Nat,
  OpId,
  Station,
  Text,
  Track,
  TrackId,
  WakeJob,
  WakeTarget,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { Fault, Generation as GenerationSchema, Text as TextSchema, WakeId } from '@/wire'

const decodeGeneration = Schema.decodeEffect(GenerationSchema)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeText = Schema.decodeEffect(TextSchema)

function toWakeId(seq: AuditSeq): Effect.Effect<WakeId, Fault> {
  return decodeWakeId(`wake-${seq}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid wakeId: ${err.message}` })),
  )
}

function callbackHintForTarget(
  workspaceId: WorkspaceId,
  target: WakeTarget,
  trackId?: TrackId | undefined,
): string {
  if (target._tag === 'Firstmate')
    return `-w ${workspaceId} --lease-gen ${target.leaseGen}`
  return trackId !== undefined
    ? `-w ${workspaceId} --mate ${target.mateId} --gen ${target.generation} --track ${trackId}`
    : `-w ${workspaceId} --mate ${target.mateId} --gen ${target.generation}`
}

export const prepareAskOpen = Effect.fn('core/collaboration/prepareAskOpen')(function* (input: {
  readonly askId: AskId
  readonly asker: Station
  readonly track: Option.Option<Track>
  readonly trackId?: TrackId | undefined
  readonly question: Text
  readonly options?: ReadonlyArray<AskOption> | undefined
  readonly existing: Option.Option<Ask>
  readonly at: Nat
}) {
  if (Option.isSome(input.existing)) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Ask ${input.askId} already exists.`,
    })
  }
  if (input.trackId !== undefined) {
    if (Option.isNone(input.track)) {
      return yield* Fault.make({
        code: 'NOT_FOUND',
        message: `Track ${input.trackId} not found.`,
      })
    }
    if (input.track.value.status === 'retired') {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Track ${input.trackId} is retired and cannot accept new Asks.`,
      })
    }
    if (input.asker._tag === 'Mate' && input.track.value.mateId !== input.asker.mateId) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Mate ${input.asker.mateId} cannot open an Ask on track ${input.trackId} owned by ${input.track.value.mateId}.`,
      })
    }
  }
  const version = yield* decodeGeneration(1).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const options = input.options !== undefined
    ? [...input.options]
    : []
  const ask: Ask = {
    askId: input.askId,
    version,
    asker: input.asker,
    question: input.question,
    options,
    state: { _tag: 'Open' },
    createdAt: input.at,
    updatedAt: input.at,
    ...(input.trackId !== undefined
      ? { trackId: input.trackId }
      : {}),
  }
  return ask
})

export const prepareAskReply = Effect.fn('core/collaboration/prepareAskReply')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly ask: Ask
  readonly caller: Caller
  readonly via: EntryVia
  readonly expectedVersion: Generation
  readonly quote: Text
  readonly origin?: Text | undefined
  readonly selectedOptionId?: Id | undefined
  readonly followups?: ReadonlyArray<FollowupDraft> | undefined
  readonly wakeRequester?: boolean | undefined
  readonly targetAssignment: Option.Option<Assignment>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (input.ask.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Ask ${input.ask.askId} is already ${input.ask.state._tag}.`,
    })
  }
  if (input.ask.version !== input.expectedVersion) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Expected ask version ${input.expectedVersion}, but current version is ${input.ask.version}.`,
    })
  }
  if (input.selectedOptionId !== undefined) {
    const matched = Array.some(input.ask.options, o => o.id === input.selectedOptionId)
    if (!matched) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Selected option "${input.selectedOptionId}" is not in ask ${input.ask.askId}.`,
      })
    }
  }

  const updatedAsk: Ask = {
    ...input.ask,
    state: {
      _tag: 'Answered',
      reply: {
        via: input.via,
        quote: input.quote,
        answeredVersion: input.ask.version,
        answeredAt: input.at,
        ...(input.origin !== undefined
          ? { origin: input.origin }
          : {}),
        ...(input.selectedOptionId !== undefined
          ? { selectedOptionId: input.selectedOptionId }
          : {}),
      },
    },
    updatedAt: input.at,
  }

  const createdFollowups: Array<Followup> = []
  for (const draft of input.followups ?? []) {
    const owner = draft.owner ?? input.ask.asker
    if (
      input.caller._tag === 'Mate'
      && (owner._tag !== 'Mate' || owner.mateId !== input.caller.mateId)
    ) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Mate ${input.caller.mateId} may only assign followups to itself.`,
      })
    }
    const trackId = draft.trackId ?? input.ask.trackId
    createdFollowups.push({
      followupId: draft.followupId,
      askId: input.ask.askId,
      owner,
      summary: draft.summary,
      replyQuote: input.quote,
      status: 'unclaimed',
      createdAt: input.at,
      updatedAt: input.at,
      ...(trackId !== undefined
        ? { trackId }
        : {}),
    })
  }

  const isInSessionDirectReply
    = (input.ask.asker._tag === 'Firstmate' && input.caller._tag === 'Firstmate')
      || (input.ask.asker._tag === 'Mate'
        && input.caller._tag === 'Mate'
        && input.caller.mateId === input.ask.asker.mateId)

  let wake: WakeJob | undefined
  if (!isInSessionDirectReply && input.wakeRequester !== false) {
    let wakeTarget: WakeTarget | undefined
    if (input.ask.asker._tag === 'Mate') {
      if (Option.isSome(input.targetAssignment) && input.targetAssignment.value.state._tag !== 'Unbound') {
        wakeTarget = {
          _tag: 'Mate',
          mateId: input.ask.asker.mateId,
          generation: input.targetAssignment.value.generation,
        }
      }
    }
    else if (Option.isSome(input.activeLeaseGen)) {
      wakeTarget = {
        _tag: 'Firstmate',
        leaseGen: input.activeLeaseGen.value,
      }
    }

    if (wakeTarget !== undefined) {
      const wakeId = yield* toWakeId(input.auditSeq)
      const hint = callbackHintForTarget(input.workspaceId, wakeTarget, input.ask.trackId)
      const lines: Array<string> = [
        hint,
        `Ask Answered (${input.ask.askId}, via: ${input.via})`,
        `Original Question: ${input.ask.question}`,
        `[User Reply Quote${input.origin !== undefined
          ? ` (${input.origin})`
          : ''}]`,
        `"${input.quote}"`,
      ]
      if (input.selectedOptionId !== undefined)
        lines.push(`Selected Option: ${input.selectedOptionId}`)
      if (createdFollowups.length > 0) {
        lines.push('Followups Created:')
        for (const f of createdFollowups)
          lines.push(`- ${f.followupId}: ${f.summary}`)
      }
      const message = yield* decodeText(Array.join(lines, '\n')).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Wake message exceeds Text limit: ${err.message}` })),
      )
      wake = {
        wakeId,
        target: wakeTarget,
        cause: { _tag: 'AskReply', askId: input.ask.askId, auditSeq: input.auditSeq },
        authority: 'has-user-quote',
        message,
        urgent: false,
        status: { _tag: 'Queued' },
      }
    }
  }

  return {
    ask: updatedAsk,
    followups: createdFollowups,
    wake,
  } as const
})

export const prepareAskCancel = Effect.fn('core/collaboration/prepareAskCancel')(function* (input: {
  readonly ask: Ask
  readonly reason: Text
  readonly supersededBy?: AskId | undefined
  readonly at: Nat
}) {
  if (input.ask.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Ask ${input.ask.askId} is ${input.ask.state._tag} and cannot be cancelled.`,
    })
  }
  const cancelled: Ask = {
    ...input.ask,
    state: {
      _tag: 'Cancelled',
      cancel: {
        reason: input.reason,
        cancelledAt: input.at,
        ...(input.supersededBy !== undefined
          ? { supersededBy: input.supersededBy }
          : {}),
      },
    },
    updatedAt: input.at,
  }
  return cancelled
})

export const prepareAskReopen = Effect.fn('core/collaboration/prepareAskReopen')(function* (input: {
  readonly ask: Ask
  readonly at: Nat
}) {
  if (input.ask.state._tag !== 'Answered') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Ask ${input.ask.askId} is ${input.ask.state._tag}; only Answered asks can be reopened.`,
    })
  }
  const nextVersion = yield* decodeGeneration(input.ask.version + 1).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const reopened: Ask = {
    ...input.ask,
    version: nextVersion,
    state: { _tag: 'Open' },
    updatedAt: input.at,
  }
  return reopened
})

export const prepareFollowupUpdate = Effect.fn('core/collaboration/prepareFollowupUpdate')(function* (input: {
  readonly followup: Followup
  readonly status: 'in_progress' | 'resolved'
  readonly disposition?: Text | undefined
  readonly linkedCoordId?: CoordId | undefined
  readonly linkedDeliverId?: Id | undefined
  readonly at: Nat
}) {
  if (input.followup.status === 'resolved') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Followup ${input.followup.followupId} is already resolved.`,
    })
  }
  const nextDisposition = input.disposition ?? input.followup.disposition
  const nextCoord = input.linkedCoordId ?? input.followup.linkedCoordId
  const nextDeliver = input.linkedDeliverId ?? input.followup.linkedDeliverId
  const updated: Followup = {
    ...input.followup,
    status: input.status,
    updatedAt: input.at,
    ...(nextDisposition !== undefined
      ? { disposition: nextDisposition }
      : {}),
    ...(nextCoord !== undefined
      ? { linkedCoordId: nextCoord }
      : {}),
    ...(nextDeliver !== undefined
      ? { linkedDeliverId: nextDeliver }
      : {}),
  }
  return updated
})

export const prepareCoordOpen = Effect.fn('core/collaboration/prepareCoordOpen')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly coordId: CoordId
  readonly requesterMateId: MateId
  readonly track: Option.Option<Track>
  readonly trackId?: TrackId | undefined
  readonly summary: Text
  readonly relatedAskId?: AskId | undefined
  readonly existing: Option.Option<Coordination>
  readonly activeLeaseGen: Option.Option<Generation>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (Option.isSome(input.existing)) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `Coordination ${input.coordId} already exists.`,
    })
  }
  if (input.trackId !== undefined) {
    if (Option.isNone(input.track)) {
      return yield* Fault.make({
        code: 'NOT_FOUND',
        message: `Track ${input.trackId} not found.`,
      })
    }
    if (input.track.value.status === 'retired') {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: `Track ${input.trackId} is retired.`,
      })
    }
    if (input.track.value.mateId !== input.requesterMateId) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: `Mate ${input.requesterMateId} cannot open coordination on track ${input.trackId} owned by ${input.track.value.mateId}.`,
      })
    }
  }

  const coord: Coordination = {
    coordId: input.coordId,
    requesterMateId: input.requesterMateId,
    summary: input.summary,
    state: { _tag: 'Open' },
    createdAt: input.at,
    updatedAt: input.at,
    ...(input.trackId !== undefined
      ? { trackId: input.trackId }
      : {}),
    ...(input.relatedAskId !== undefined
      ? { relatedAskId: input.relatedAskId }
      : {}),
  }

  let wake: WakeJob | undefined
  if (Option.isSome(input.activeLeaseGen)) {
    const wakeTarget: WakeTarget = { _tag: 'Firstmate', leaseGen: input.activeLeaseGen.value }
    const wakeId = yield* toWakeId(input.auditSeq)
    const hint = callbackHintForTarget(input.workspaceId, wakeTarget)
    const lines: Array<string> = [
      hint,
      `[Context-Only · Mate Coordination Request ${coord.coordId}]`,
      `From Mate: ${coord.requesterMateId}${coord.trackId !== undefined
        ? ` (track: ${coord.trackId})`
        : ''}`,
    ]
    if (coord.relatedAskId !== undefined)
      lines.push(`Related Ask: ${coord.relatedAskId}`)
    lines.push(coord.summary)
    const message = yield* decodeText(Array.join(lines, '\n')).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Wake message exceeds Text limit: ${err.message}` })),
    )
    wake = {
      wakeId,
      target: wakeTarget,
      cause: { _tag: 'CoordOpen', coordId: coord.coordId, auditSeq: input.auditSeq },
      authority: 'context-only',
      message,
      urgent: false,
      status: { _tag: 'Queued' },
    }
  }

  return { coord, wake } as const
})

export const prepareCoordRespond = Effect.fn('core/collaboration/prepareCoordRespond')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly coord: Coordination
  readonly response: Text
  readonly requesterAssignment: Option.Option<Assignment>
  readonly auditSeq: AuditSeq
  readonly at: Nat
}) {
  if (input.coord.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Coordination ${input.coord.coordId} is already ${input.coord.state._tag}.`,
    })
  }
  const updated: Coordination = {
    ...input.coord,
    state: {
      _tag: 'Responded',
      response: input.response,
      respondedAt: input.at,
    },
    updatedAt: input.at,
  }

  let wake: WakeJob | undefined
  if (Option.isSome(input.requesterAssignment) && input.requesterAssignment.value.state._tag !== 'Unbound') {
    const wakeTarget: WakeTarget = {
      _tag: 'Mate',
      mateId: input.coord.requesterMateId,
      generation: input.requesterAssignment.value.generation,
    }
    const wakeId = yield* toWakeId(input.auditSeq)
    const hint = callbackHintForTarget(input.workspaceId, wakeTarget, input.coord.trackId)
    const lines = [
      hint,
      `[Context-Only · Firstmate Coordination Response (${input.coord.coordId})]`,
      input.response,
    ]
    const message = yield* decodeText(Array.join(lines, '\n')).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Wake message exceeds Text limit: ${err.message}` })),
    )
    wake = {
      wakeId,
      target: wakeTarget,
      cause: { _tag: 'CoordRespond', coordId: input.coord.coordId, auditSeq: input.auditSeq },
      authority: 'context-only',
      message,
      urgent: false,
      status: { _tag: 'Queued' },
    }
  }

  return { coord: updated, wake } as const
})

export const prepareCoordCancel = Effect.fn('core/collaboration/prepareCoordCancel')(function* (input: {
  readonly coord: Coordination
  readonly reason: Text
  readonly at: Nat
}) {
  if (input.coord.state._tag !== 'Open') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Coordination ${input.coord.coordId} is already ${input.coord.state._tag}.`,
    })
  }
  const cancelled: Coordination = {
    ...input.coord,
    state: {
      _tag: 'Cancelled',
      reason: input.reason,
      cancelledAt: input.at,
    },
    updatedAt: input.at,
  }
  return cancelled
})

export const prepareVerticalWake = Effect.fn('core/collaboration/prepareVerticalWake')(function* (input: {
  readonly workspaceId: WorkspaceId
  readonly opId: OpId
  readonly target: WakeTarget
  readonly trackId?: TrackId | undefined
  readonly agentStatement?: Text | undefined
  readonly userQuote?: Text | undefined
  readonly quoteOrigin?: Text | undefined
  readonly urgent: boolean
  readonly auditSeq: AuditSeq
}) {
  if (input.agentStatement === undefined && input.userQuote === undefined) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: 'wake.send requires agentStatement, userQuote, or both.',
    })
  }

  const wakeId = yield* toWakeId(input.auditSeq)
  const hint = callbackHintForTarget(input.workspaceId, input.target, input.trackId)
  const lines: Array<string> = [hint]

  if (input.userQuote !== undefined) {
    const originPart = input.quoteOrigin !== undefined
      ? ` (origin: ${input.quoteOrigin})`
      : ''
    lines.push(`[User Quote${originPart}]`, `"${input.userQuote}"`)
  }
  if (input.agentStatement !== undefined) {
    lines.push(
      '[Context-Only · Agent Statement (reference only, no implicit approval)]',
      input.agentStatement,
    )
  }

  const message = yield* decodeText(Array.join(lines, '\n')).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Wake message exceeds Text limit: ${err.message}` })),
  )

  const job: WakeJob = {
    wakeId,
    target: input.target,
    cause: { _tag: 'ExplicitWake', opId: input.opId, auditSeq: input.auditSeq },
    authority: input.userQuote !== undefined
      ? 'has-user-quote'
      : 'context-only',
    message,
    urgent: input.urgent,
    status: { _tag: 'Queued' },
  }
  return job
})
