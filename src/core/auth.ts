import type { Assignment, Caller, EventsQueryRole, Generation, Text, TrackId, WakeJob } from '@/wire'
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
  trackId: TrackId,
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
        message: `Stale generation ${expectedGen} for track ${trackId}.`,
      }),
    )
  }
  return Effect.void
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

export function authorizeTrackSummaryWrite(
  caller: Option.Option<Caller>,
  trackId: TrackId,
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
      if (caller.value.trackId !== trackId) {
        return Effect.fail(
          Fault.make({
            code: 'FORBIDDEN',
            message: `Cross-track write rejected: caller belongs to ${caller.value.trackId}, not ${trackId}.`,
          }),
        )
      }
      return requireActiveMateGeneration(trackId, caller.value.generation, currentAssignment)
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
      const targetTrackId = wake.target.trackId
      const targetGen = wake.target.generation
      if (caller.value._tag === 'Mate') {
        if (caller.value.trackId !== targetTrackId) {
          return Effect.fail(
            Fault.make({
              code: 'FORBIDDEN',
              message: `Cross-track wake.done rejected: caller is ${caller.value.trackId}, wake belongs to ${targetTrackId}.`,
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
        return requireActiveMateGeneration(targetTrackId, targetGen, currentAssignment).pipe(
          Effect.andThen(ensureSettleableStatus(true)),
        )
      }
      if (caller.value._tag === 'Firstmate') {
        return requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen).pipe(
          Effect.andThen(requireActiveMateGeneration(targetTrackId, targetGen, currentAssignment)),
          Effect.andThen(ensureSettleableStatus(false)),
        )
      }
      return requireActiveMateGeneration(targetTrackId, targetGen, currentAssignment).pipe(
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
      return requireActiveMateGeneration(caller.value.trackId, caller.value.generation, currentAssignment)
    case 'NoticeOnly':
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: 'NoticeOnly caller cannot acknowledge wakes.',
        }),
      )
  }
}

export function authorizeEventSubscription(
  caller: Option.Option<Caller>,
  query: {
    readonly role?: EventsQueryRole | undefined
    readonly trackId?: TrackId | undefined
    readonly generation?: Generation | undefined
    readonly sessionFile?: Text | undefined
  },
  currentAssignment: Option.Option<Assignment>,
  activeLeaseGen: Option.Option<Generation>,
): Effect.Effect<
  Option.Option<{
    readonly trackId: TrackId
    readonly generation: Generation
    readonly sessionFile: Text
  }>,
  Fault
> {
  if (query.role === undefined || query.role === 'board')
    return Effect.succeedNone

  if (query.role === 'mate') {
    if (query.trackId === undefined || query.generation === undefined) {
      return Effect.fail(
        Fault.make({
          code: 'INVALID_STATE',
          message: 'Mate SSE subscription requires trackId and generation query parameters.',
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
    if (caller.value.trackId !== query.trackId) {
      return Effect.fail(
        Fault.make({
          code: 'FORBIDDEN',
          message: `Cross-track SSE subscription rejected: caller is ${caller.value.trackId}, requested ${query.trackId}.`,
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
    const targetTrackId = query.trackId
    const targetGen = query.generation
    const requestedSessionFile = query.sessionFile
    return requireActiveMateGeneration(targetTrackId, targetGen, currentAssignment).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (Option.isNone(currentAssignment))
            return Effect.fail(Fault.make({ code: 'STALE_GENERATION', message: `No active assignment for ${targetTrackId}.` }))
          const piSessionOpt = extractPiSessionFile(currentAssignment.value)
          if (Option.isNone(piSessionOpt)) {
            return Effect.fail(
              Fault.make({
                code: 'FORBIDDEN',
                message: `Mate SSE wake subscription requires an active Pi binding on track ${targetTrackId}.`,
              }),
            )
          }
          if (requestedSessionFile === undefined || requestedSessionFile !== piSessionOpt.value) {
            return Effect.fail(
              Fault.make({
                code: 'FORBIDDEN',
                message: `Mate SSE wake subscription requires matching Pi sessionFile for track ${targetTrackId} generation ${targetGen}.`,
              }),
            )
          }
          return Effect.succeedSome({
            trackId: targetTrackId,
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
  return Effect.as(
    requireActiveFirstmateLease(caller.value.leaseGen, activeLeaseGen),
    Option.none(),
  )
}
