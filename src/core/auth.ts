import type {
  Ask,
  Assignment,
  Caller,
  Coordination,
  EntryVia,
  EventsQueryRole,
  Followup,
  Generation,
  MateId,
  Station,
  Text,
  WakeJob,
} from '@/wire'
import { Effect, Option } from 'effect'
import { Fault } from '@/wire'

export function extractPiSessionFile(assignment: Assignment): Option.Option<Text> {
  if (assignment.state._tag === 'Managed' && assignment.state.handle.binding._tag === 'Pi')
    return Option.some(assignment.state.handle.binding.sessionFile)
  if (assignment.state._tag === 'Companion' && assignment.state.binding._tag === 'Pi')
    return Option.some(assignment.state.binding.sessionFile)
  return Option.none()
}

function requireActiveFirstmateLease(
  callerLeaseGen: Generation,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(activeLeaseGen) || activeLeaseGen.value !== callerLeaseGen) {
    return Effect.fail(
      Fault.make({
        code: 'STALE_GENERATION',
        message: `Stale or inactive Firstmate leaseGen ${callerLeaseGen}.`,
      }),
    )
  }
  return Effect.void
}

function requireActiveMateGeneration(
  mateId: MateId,
  expectedGen: Generation,
  currentAssignment: Option.Option<Assignment>,
): Effect.Effect<void, Fault> {
  if (
    Option.isNone(currentAssignment)
    || currentAssignment.value.state._tag === 'Unbound'
    || currentAssignment.value.generation !== expectedGen
  ) {
    return Effect.fail(
      Fault.make({
        code: 'STALE_GENERATION',
        message: `Stale generation ${expectedGen} for mate ${mateId}.`,
      }),
    )
  }
  return Effect.void
}

export function authorizeNonNoticeCaller(
  caller: Option.Option<Caller>,
  callerAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
  verb: string,
): Effect.Effect<Exclude<Caller, { readonly _tag: 'NoticeOnly' }>, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: `${verb} requires explicit caller identity.`,
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.succeed(caller.value)
    case 'Firstmate': {
      const fm = caller.value
      return Effect.as(requireActiveFirstmateLease(fm.leaseGen, activeLeaseGen), fm)
    }
    case 'Mate': {
      const mate = caller.value
      return Effect.as(requireActiveMateGeneration(mate.mateId, mate.generation, callerAssignment), mate)
    }
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: `NoticeOnly caller cannot invoke ${verb}.`,
        }),
      )
  }
}

export function authorizeNoticeEmit(caller: Option.Option<Caller>): Effect.Effect<void, Fault> {
  if (Option.isNone(caller) || caller.value._tag === 'NoticeOnly')
    return Effect.void
  return Effect.fail(
    Fault.make({
      code: 'FORBIDDEN',
      message: `notice.emit requires anonymous or NoticeOnly caller (got ${caller.value._tag}).`,
    }),
  )
}

export function authorizeControlWrite(
  caller: Option.Option<Caller>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'Write operation requires explicit caller identity (anonymous requests are read-only).',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'NoticeOnly':
    case 'Mate':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: `Caller ${caller.value._tag} is not permitted to perform control-plane writes.`,
        }),
      )
  }
}

export function authorizeMateUpdate(
  caller: Option.Option<Caller>,
  mateId: MateId,
  mutatesDelegation: boolean,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'mate.update requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot write core collaboration facts.',
        }),
      )
    case 'Mate': {
      if (caller.value.mateId !== mateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-mate update rejected: caller belongs to ${caller.value.mateId}, not ${mateId}.`,
          }),
        )
      }
      if (mutatesDelegation) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: 'Mate caller may only update its own continuity memory, not mandate or standing.',
          }),
        )
      }
      return requireActiveMateGeneration(mateId, caller.value.generation, currentAssignment)
    }
  }
}

export function authorizeTrackSummaryWrite(
  caller: Option.Option<Caller>,
  ownerMateId: MateId,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'track.summary requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot write core collaboration facts.',
        }),
      )
    case 'Mate': {
      if (caller.value.mateId !== ownerMateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-mate write rejected: caller belongs to ${caller.value.mateId}, track belongs to ${ownerMateId}.`,
          }),
        )
      }
      return requireActiveMateGeneration(ownerMateId, caller.value.generation, currentAssignment)
    }
  }
}

export function authorizeWakeDone(
  caller: Option.Option<Caller>,
  wake: WakeJob,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'wake.done requires explicit caller identity.',
      }),
    )
  }
  if (caller.value._tag === 'NoticeOnly') {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'NoticeOnly caller cannot acknowledge wakes.',
      }),
    )
  }
  const ensureSettleableStatus = (isTargetOwner: boolean): Effect.Effect<void, Fault> => {
    if (wake.status._tag === 'Queued') {
      return Effect.fail(
        Fault.make({
          code: 'INVALID_STATE',
          message: 'wake.done cannot settle a Queued wake that has not been claimed.',
        }),
      )
    }
    if (wake.status._tag === 'Sending' && !isTargetOwner) {
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'Only the target station may acknowledge an in-flight Sending wake.',
        }),
      )
    }
    return Effect.void
  }

  switch (wake.target._tag) {
    case 'Mate': {
      const targetMateId = wake.target.mateId
      const targetGen = wake.target.generation
      if (caller.value._tag === 'Mate') {
        if (caller.value.mateId !== targetMateId) {
          return Effect.fail(
            Fault.make({
              code: 'FORBIDDEN',
              message: `Cross-mate wake.done rejected: caller is ${caller.value.mateId}, wake belongs to ${targetMateId}.`,
            }),
          )
        }
        if (caller.value.generation !== targetGen) {
          return Effect.fail(
            Fault.make({
              code: 'STALE_GENERATION',
              message: `Caller generation ${caller.value.generation} does not match wake generation ${targetGen}.`,
            }),
          )
        }
        return requireActiveMateGeneration(targetMateId, targetGen, currentAssignment).pipe(
          Effect.andThen(ensureSettleableStatus(true)),
        )
      }
      if (caller.value._tag === 'Firstmate') {
        return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen).pipe(
          Effect.andThen(requireActiveMateGeneration(targetMateId, targetGen, currentAssignment)),
          Effect.andThen(ensureSettleableStatus(false)),
        )
      }
      return requireActiveMateGeneration(targetMateId, targetGen, currentAssignment).pipe(
        Effect.andThen(ensureSettleableStatus(false)),
      )
    }
    case 'Firstmate': {
      if (caller.value._tag === 'Mate') {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: 'Mate caller cannot acknowledge Firstmate wakes.',
          }),
        )
      }
      if (caller.value._tag === 'Firstmate') {
        if (caller.value.leaseGen !== wake.target.leaseGen) {
          return Effect.fail(
            Fault.make({
              code: 'STALE_GENERATION',
              message: `Stale Firstmate leaseGen ${caller.value.leaseGen}; wake expects ${wake.target.leaseGen}.`,
            }),
          )
        }
        return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen).pipe(
          Effect.andThen(ensureSettleableStatus(true)),
        )
      }
      return requireActiveFirstmateLease(wake.target.leaseGen, activeLeaseGen).pipe(
        Effect.andThen(ensureSettleableStatus(false)),
      )
    }
  }
}

export function authorizeWakeDoneAbsent(
  caller: Option.Option<Caller>,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'wake.done requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'Mate':
      return requireActiveMateGeneration(caller.value.mateId, caller.value.generation, currentAssignment)
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot acknowledge wakes.',
        }),
      )
  }
}

export type EventSubscriptionMode
  = | { readonly _tag: 'Observer' }
    | {
      readonly _tag: 'MateWake'
      readonly mateId: MateId
      readonly generation: Generation
      readonly sessionFile: Text
    }
    | {
      readonly _tag: 'FirstmateWake'
      readonly leaseGen: Generation
    }

export function authorizeAskOpen(
  caller: Option.Option<Caller>,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<Station, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'ask.open requires Firstmate or Mate caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Firstmate':
      return Effect.as(
        requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen),
        { _tag: 'Firstmate' as const },
      )
    case 'Mate': {
      const mateId = caller.value.mateId
      return Effect.as(
        requireActiveMateGeneration(mateId, caller.value.generation, currentAssignment),
        { _tag: 'Mate' as const, mateId },
      )
    }
    case 'Board':
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: `Caller ${caller.value._tag} cannot open an Ask to user.`,
        }),
      )
  }
}

export function authorizeAskReply(
  caller: Option.Option<Caller>,
  ask: Ask,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<EntryVia, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'ask.reply requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.succeed('board' as const)
    case 'Firstmate':
      return Effect.as(
        requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen),
        'firstmate' as const,
      )
    case 'Mate': {
      const callerMateId = caller.value.mateId
      if (ask.asker._tag !== 'Mate' || ask.asker.mateId !== callerMateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-station ask.reply rejected for mate ${callerMateId}; relay user quote to Firstmate via coord.open instead.`,
          }),
        )
      }
      return Effect.as(
        requireActiveMateGeneration(callerMateId, caller.value.generation, currentAssignment),
        'mate' as const,
      )
    }
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot record Ask replies.',
        }),
      )
  }
}

export function authorizeAskCancel(
  caller: Option.Option<Caller>,
  ask: Ask,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'ask.cancel requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'Mate': {
      if (ask.asker._tag !== 'Mate' || ask.asker.mateId !== caller.value.mateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-station ask.cancel rejected for mate ${caller.value.mateId}.`,
          }),
        )
      }
      return requireActiveMateGeneration(caller.value.mateId, caller.value.generation, currentAssignment)
    }
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot cancel Asks.',
        }),
      )
  }
}

export function authorizeFollowupUpdate(
  caller: Option.Option<Caller>,
  followup: Followup,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'followup.update requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'Mate': {
      if (followup.owner._tag !== 'Mate' || followup.owner.mateId !== caller.value.mateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-station followup.update rejected for mate ${caller.value.mateId}.`,
          }),
        )
      }
      return requireActiveMateGeneration(caller.value.mateId, caller.value.generation, currentAssignment)
    }
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot update followups.',
        }),
      )
  }
}

export function authorizeCoordOpen(
  caller: Option.Option<Caller>,
  currentAssignment: Option.Option<Assignment>,
): Effect.Effect<MateId, Fault> {
  if (Option.isNone(caller) || caller.value._tag !== 'Mate') {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'coord.open is strictly restricted to active Mate callers requesting Firstmate coordination.',
      }),
    )
  }
  const mateId = caller.value.mateId
  return Effect.as(
    requireActiveMateGeneration(mateId, caller.value.generation, currentAssignment),
    mateId,
  )
}

export function authorizeCoordCancel(
  caller: Option.Option<Caller>,
  coord: Coordination,
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'coord.cancel requires explicit caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'Mate': {
      if (coord.requesterMateId !== caller.value.mateId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-mate coord.cancel rejected: caller is ${caller.value.mateId}, coord belongs to ${coord.requesterMateId}.`,
          }),
        )
      }
      return requireActiveMateGeneration(caller.value.mateId, caller.value.generation, currentAssignment)
    }
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot cancel coordinations.',
        }),
      )
  }
}

export function authorizeWakeSend(
  caller: Option.Option<Caller>,
  target: Station,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<void, Fault> {
  if (Option.isNone(caller)) {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'wake.send requires Board or active Firstmate caller identity.',
      }),
    )
  }
  switch (caller.value._tag) {
    case 'Board':
      return Effect.void
    case 'Firstmate':
      if (target._tag !== 'Mate') {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: 'Firstmate vertical wake.send may only target a Mate station.',
          }),
        )
      }
      return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen)
    case 'Mate':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'Peer Mate-to-Mate or arbitrary Mate wakes are forbidden; use ask.open or coord.open instead.',
        }),
      )
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot send wakes.',
        }),
      )
  }
}

export function authorizeEventSubscription(
  caller: Option.Option<Caller>,
  query: {
    readonly role?: EventsQueryRole | undefined
    readonly mateId?: MateId | undefined
    readonly generation?: Generation | undefined
    readonly sessionFile?: Text | undefined
  },
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<EventSubscriptionMode, Fault> {
  if (query.role === undefined || query.role === 'board')
    return Effect.succeed<EventSubscriptionMode>({ _tag: 'Observer' })

  if (query.role === 'mate') {
    if (query.mateId === undefined || query.generation === undefined) {
      return Effect.fail(
        Fault.make({
          code: 'INVALID_STATE',
          message: 'Mate SSE subscription requires mateId and generation query parameters.',
        }),
      )
    }
    if (Option.isNone(caller) || caller.value._tag !== 'Mate') {
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'Mate SSE wake subscription requires matching Mate caller identity.',
        }),
      )
    }
    if (caller.value.mateId !== query.mateId) {
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: `Cross-mate SSE subscription rejected: caller is ${caller.value.mateId}, requested ${query.mateId}.`,
        }),
      )
    }
    if (caller.value.generation !== query.generation) {
      return Effect.fail(
        Fault.make({
          code: 'STALE_GENERATION',
          message: `Caller generation ${caller.value.generation} does not match requested generation ${query.generation}.`,
        }),
      )
    }
    const targetMateId = query.mateId
    const targetGen = query.generation
    const requestedSessionFile = query.sessionFile
    return requireActiveMateGeneration(targetMateId, targetGen, currentAssignment).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isNone(currentAssignment))
            return Effect.fail(Fault.make({ code: 'STALE_GENERATION', message: `No active assignment for ${targetMateId}.` }))
          const piSessionOpt = extractPiSessionFile(currentAssignment.value)
          if (Option.isNone(piSessionOpt)) {
            return Effect.fail(
              Fault.make({
                code: 'FORBIDDEN',
                message: `Mate SSE wake subscription requires an active Pi binding on mate ${targetMateId}.`,
              }),
            )
          }
          if (requestedSessionFile === undefined || requestedSessionFile !== piSessionOpt.value) {
            return Effect.fail(
              Fault.make({
                code: 'FORBIDDEN',
                message: `Mate SSE wake subscription requires matching Pi sessionFile for mate ${targetMateId} generation ${targetGen}.`,
              }),
            )
          }
          return Effect.succeed<EventSubscriptionMode>({
            _tag: 'MateWake',
            mateId: targetMateId,
            generation: targetGen,
            sessionFile: requestedSessionFile,
          })
        }),
      ),
    )
  }

  if (Option.isNone(caller) || caller.value._tag !== 'Firstmate') {
    return Effect.fail(
      Fault.make({
        code: 'FORBIDDEN',
        message: 'Firstmate SSE subscription requires matching Firstmate caller identity.',
      }),
    )
  }
  const leaseGen = caller.value.leaseGen
  return Effect.as(
    requireActiveFirstmateLease(leaseGen, activeLeaseGen),
    { _tag: 'FirstmateWake' as const, leaseGen },
  )
}
