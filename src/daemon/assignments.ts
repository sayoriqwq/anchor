import type { PresetResolver } from './presets'
import type { WorkspaceRuntime } from './workspaces'
import type { WorkspaceStore } from '@/storage/store'
import type { ManagedLifecyclePort } from '@/wake/ports'
import type {
  Assignment,
  AssignmentAttachPayload,
  AssignmentBindSessionPayload,
  AssignmentDispatchPayload,
  AssignmentHandoverPayload,
  AssignmentTarget,
  Caller,
  DispatchInput,
  ManagedCliHandle,
  MateId,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option } from 'effect'
import { authorizeControlWrite, authorizeMateUpdate } from '@/core/auth'
import { hostSessionKey, mateStationKey } from '@/core/keys'
import { deriveActiveReworks } from '@/core/projections'
import {
  buildAttachTransition,
  buildDispatchTransition,
  buildHandoverTransition,
  validateDispatchPreconditions,
  validateHandoverPreconditions,
} from '@/core/transitions'
import { withStationLock } from '@/wake/dispatcher'
import {
  AssignmentAttachResponse,
  AssignmentBindSessionResponse,
  AssignmentDispatchResponse,
  AssignmentHandoverResponse,
  Fault,
} from '@/wire'

function releasePreparedOnAbort(lifecycle: ManagedLifecyclePort, handle: ManagedCliHandle) {
  return lifecycle.release(handle).pipe(
    Effect.tapError(err => Effect.logWarning(`Failed to release prepared managed handle after abort: ${err.message}`)),
    Effect.orElseSucceed(() => undefined),
  )
}

interface PreparedManagedState {
  readonly handle: ManagedCliHandle
  transferred: boolean
}

const acquireManagedHandle = Effect.fn('daemon/assignments/acquireManagedHandle')(function* (
  store: WorkspaceStore,
  lifecycle: ManagedLifecyclePort,
  input: DispatchInput,
) {
  return yield* Effect.acquireRelease(
    lifecycle.prepare(input).pipe(
      Effect.map((handle): PreparedManagedState => ({
        handle,
        transferred: false,
      })),
    ),
    state =>
      state.transferred
        ? Effect.void
        : store
            .findActiveAssignmentBySession(hostSessionKey(state.handle.binding))
            .pipe(
              Effect.flatMap(activeOwner =>
                Option.isSome(activeOwner)
                  ? Effect.void
                  : releasePreparedOnAbort(lifecycle, state.handle),
              ),
              Effect.tapError(err =>
                Effect.logWarning(
                  `Skipped releasing prepared handle after abort because active-session lookup failed: ${err.message}`,
                ),
              ),
              Effect.orElseSucceed(() => undefined),
            ),
  )
})

export const handleAssignmentDispatch = Effect.fn('daemon/assignments/handleAssignmentDispatch')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentDispatchPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
  readonly presetResolver: PresetResolver
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt, presetResolver } = input
  const activeLease = yield* ws.store.getActiveLease()
  yield* authorizeControlWrite(caller, activeLease)

  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    instruction: payload.instruction,
    preset: payload.preset ?? null,
  }
  const cached = yield* ws.store.lookupOperation({
    opId: payload.opId,
    verb: 'assignment.dispatch',
    fingerprint,
    responseSchema: AssignmentDispatchResponse,
  })
  if (Option.isSome(cached))
    return cached.value

  const preMate = yield* ws.store.getMate(mateId)
  const preAssignment = yield* ws.store.getAssignment(mateId)
  const preExit = yield* Effect.exit(
    validateDispatchPreconditions({
      mate: preMate,
      mateId,
      existingAssignment: preAssignment,
      conflictingSessionOwner: Option.none(),
    }),
  )
  if (preExit._tag === 'Failure') {
    const recheck = yield* ws.store.lookupOperation({
      opId: payload.opId,
      verb: 'assignment.dispatch',
      fingerprint,
      responseSchema: AssignmentDispatchResponse,
    })
    if (Option.isSome(recheck))
      return recheck.value
    return yield* Effect.failCause(preExit.cause)
  }

  if (payload.preset !== undefined)
    yield* presetResolver.getPreset(payload.preset)

  if (Option.isNone(lifecycleOpt)) {
    return yield* Fault.make({
      code: 'UNAVAILABLE',
      message: 'assignment.dispatch requires a configured ManagedLifecyclePort.',
    })
  }
  const lifecycle = lifecycleOpt.value
  const dispatchInput: DispatchInput = payload.preset !== undefined
    ? { mateId, instruction: payload.instruction, preset: payload.preset }
    : { mateId, instruction: payload.instruction }
  const prepared = yield* acquireManagedHandle(ws.store, lifecycle, dispatchInput)
  const modelSnapshot = yield* presetResolver.resolveForBinding(prepared.handle.binding, payload.preset)

  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const txLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, txLease)
      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'assignment.dispatch',
        fingerprint,
        responseSchema: AssignmentDispatchResponse,
        execute: Effect.gen(function* () {
          const mateOpt = yield* ws.store.getMate(mateId)
          const existingAssignment = yield* ws.store.getAssignment(mateId)
          const conflictingOwner = yield* ws.store.findActiveAssignmentConflict(prepared.handle.binding)
          const mate = yield* validateDispatchPreconditions({
            mate: mateOpt,
            mateId,
            existingAssignment,
            conflictingSessionOwner: conflictingOwner,
          })
          const activeTrackOpt = yield* ws.store.getActiveTrackByMate(mateId)
          const activeTrack = Option.getOrUndefined(activeTrackOpt)
          const decisions = yield* ws.store.listDecisionsForContext(mateId, activeTrack?.trackId)
          const openAsks = yield* ws.store.listOpenAsksForMate(mateId)
          const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsForMate(mateId)
          const openCoords = yield* ws.store.listOpenCoordsForMate(mateId)
          const mateDelivers = yield* ws.store.listDeliversByMate(mateId)
          const openDelivers = Array.filter(mateDelivers, d => d.state._tag === 'Open')
          const reworkObligations = deriveActiveReworks(mateDelivers)
          const askQuestionById = yield* ws.store.getAskQuestionMap(Array.map(unresolvedFollowups, f => f.askId))
          const updatedAt = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'assignment.dispatch',
            mateId,
            trackId: activeTrack?.trackId,
            caller,
            payload: {
              instruction: payload.instruction,
              binding: prepared.handle.binding,
              preset: payload.preset ?? null,
              modelSnapshot,
            },
          })
          const built = yield* buildDispatchTransition({
            workspaceId,
            mate,
            activeTrack,
            auditSeq: revision,
            updatedAt,
            instruction: payload.instruction,
            handle: prepared.handle,
            preset: payload.preset,
            decisions,
            openAsks,
            unresolvedFollowups,
            openCoords,
            openDelivers,
            reworkObligations,
            askQuestionById,
          })
          yield* ws.store.upsertAssignment(built.assignment)
          yield* ws.store.insertWake(built.wake, { trackId: activeTrack?.trackId })
          yield* ws.store.invalidate(['assignments', 'wakes', 'audit'])
          yield* ws.store.afterCommit(
            Effect.sync(() => {
              prepared.transferred = true
            }),
          )
          return {
            assignment: built.assignment,
            contextPack: built.contextPack,
            wake: built.wake,
            revision,
          }
        }),
      })
    }),
  )
})

export const handleAssignmentHandover = Effect.fn('daemon/assignments/handleAssignmentHandover')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentHandoverPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
  readonly presetResolver: PresetResolver
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt, presetResolver } = input
  const activeLease = yield* ws.store.getActiveLease()
  yield* authorizeControlWrite(caller, activeLease)

  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    expectedGeneration: payload.expectedGeneration,
    instruction: payload.instruction,
    target: payload.target,
  }
  const cached = yield* ws.store.lookupOperation({
    opId: payload.opId,
    verb: 'assignment.handover',
    fingerprint,
    responseSchema: AssignmentHandoverResponse,
  })
  if (Option.isSome(cached))
    return cached.value

  const preMate = yield* ws.store.getMate(mateId)
  const preAssignment = yield* ws.store.getAssignment(mateId)
  const preExit = yield* Effect.exit(
    validateHandoverPreconditions({
      mate: preMate,
      mateId,
      expectedGeneration: payload.expectedGeneration,
      existingAssignment: preAssignment,
      conflictingSessionOwner: Option.none(),
    }),
  )
  if (preExit._tag === 'Failure') {
    const recheck = yield* ws.store.lookupOperation({
      opId: payload.opId,
      verb: 'assignment.handover',
      fingerprint,
      responseSchema: AssignmentHandoverResponse,
    })
    if (Option.isSome(recheck))
      return recheck.value
    return yield* Effect.failCause(preExit.cause)
  }

  let prepared: PreparedManagedState | undefined
  let resolvedTarget: AssignmentTarget
  if (payload.target._tag === 'Managed') {
    if (payload.target.preset !== undefined)
      yield* presetResolver.getPreset(payload.target.preset)
    if (Option.isNone(lifecycleOpt)) {
      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: 'Managed handover requires a configured ManagedLifecyclePort.',
      })
    }
    const lifecycle = lifecycleOpt.value
    const dispatchInput: DispatchInput = payload.target.preset !== undefined
      ? { mateId, instruction: payload.instruction, preset: payload.target.preset }
      : { mateId, instruction: payload.instruction }
    prepared = yield* acquireManagedHandle(ws.store, lifecycle, dispatchInput)
    resolvedTarget = payload.target.preset !== undefined
      ? { _tag: 'Managed', handle: prepared.handle, preset: payload.target.preset }
      : { _tag: 'Managed', handle: prepared.handle }
  }
  else {
    resolvedTarget = { _tag: 'Companion', binding: payload.target.binding }
  }

  const targetBinding = resolvedTarget._tag === 'Managed'
    ? resolvedTarget.handle.binding
    : resolvedTarget.binding
  const presetName = resolvedTarget._tag === 'Managed'
    ? resolvedTarget.preset
    : undefined
  const modelSnapshot = yield* presetResolver.resolveForBinding(targetBinding, presetName)

  return yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const txLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, txLease)
        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'assignment.handover',
          fingerprint,
          responseSchema: AssignmentHandoverResponse,
          execute: Effect.gen(function* () {
            const mateOpt = yield* ws.store.getMate(mateId)
            const existingAssignment = yield* ws.store.getAssignment(mateId)
            const conflictingOwner = yield* ws.store.findActiveAssignmentConflict(targetBinding)
            const { mate, previousAssignment } = yield* validateHandoverPreconditions({
              mate: mateOpt,
              mateId,
              expectedGeneration: payload.expectedGeneration,
              existingAssignment,
              conflictingSessionOwner: conflictingOwner,
            })
            const activeTrackOpt = yield* ws.store.getActiveTrackByMate(mateId)
            const activeTrack = Option.getOrUndefined(activeTrackOpt)
            const previousWakes = yield* ws.store.listWakesWithNotesByMate(mateId)
            const decisions = yield* ws.store.listDecisionsForContext(mateId, activeTrack?.trackId)
            const openAsks = yield* ws.store.listOpenAsksForMate(mateId)
            const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsForMate(mateId)
            const openCoords = yield* ws.store.listOpenCoordsForMate(mateId)
            const mateDelivers = yield* ws.store.listDeliversByMate(mateId)
            const openDelivers = Array.filter(mateDelivers, d => d.state._tag === 'Open')
            const reworkObligations = deriveActiveReworks(mateDelivers)
            const askQuestionById = yield* ws.store.getAskQuestionMap(Array.map(unresolvedFollowups, f => f.askId))
            const updatedAt = yield* ws.store.nowMillis
            const revision = yield* ws.store.appendAudit({
              verb: 'assignment.handover',
              mateId,
              trackId: activeTrack?.trackId,
              caller,
              payload: {
                previousGeneration: previousAssignment.generation,
                target: resolvedTarget,
                instruction: payload.instruction,
                modelSnapshot,
              },
            })
            const built = yield* buildHandoverTransition({
              workspaceId,
              mate,
              activeTrack,
              previousGeneration: previousAssignment.generation,
              previousWakes,
              auditSeq: revision,
              updatedAt,
              instruction: payload.instruction,
              target: resolvedTarget,
              decisions,
              openAsks,
              unresolvedFollowups,
              openCoords,
              openDelivers,
              reworkObligations,
              askQuestionById,
            })
            yield* ws.store.deleteWakesByMateAndGen(mateId, previousAssignment.generation)
            yield* ws.store.upsertAssignment(built.assignment)
            yield* ws.store.insertWake(built.wake, {
              trackId: activeTrack?.trackId,
              handoverNotes: built.handoverNotes,
            })
            yield* ws.store.invalidate(['assignments', 'wakes', 'audit'])
            if (prepared !== undefined) {
              const owned = prepared
              yield* ws.store.afterCommit(
                Effect.sync(() => {
                  owned.transferred = true
                }),
              )
            }
            return {
              assignment: built.assignment,
              contextPack: built.contextPack,
              wake: built.wake,
              revision,
            }
          }),
        })
      }),
    ),
  )
})

export const handleAssignmentAttach = Effect.fn('daemon/assignments/handleAssignmentAttach')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentAttachPayload
  readonly presetResolver: PresetResolver
}) {
  const { ws, workspaceId, mateId, caller, payload, presetResolver } = input
  const modelSnapshot = yield* presetResolver.resolveForBinding(payload.binding, undefined)

  return yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'assignment.attach',
          fingerprint: {
            caller: Option.getOrNull(caller),
            mateId,
            binding: payload.binding,
            instruction: payload.instruction ?? null,
          },
          responseSchema: AssignmentAttachResponse,
          execute: Effect.gen(function* () {
            const mateOpt = yield* ws.store.getMate(mateId)
            const existingAssignment = yield* ws.store.getAssignment(mateId)
            const conflictingOwner = yield* ws.store.findActiveAssignmentConflict(payload.binding)
            const mate = yield* validateDispatchPreconditions({
              mate: mateOpt,
              mateId,
              existingAssignment,
              conflictingSessionOwner: conflictingOwner,
            })
            const activeTrackOpt = yield* ws.store.getActiveTrackByMate(mateId)
            const activeTrack = Option.getOrUndefined(activeTrackOpt)
            const decisions = yield* ws.store.listDecisionsForContext(mateId, activeTrack?.trackId)
            const openAsks = yield* ws.store.listOpenAsksForMate(mateId)
            const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsForMate(mateId)
            const openCoords = yield* ws.store.listOpenCoordsForMate(mateId)
            const mateDelivers = yield* ws.store.listDeliversByMate(mateId)
            const openDelivers = Array.filter(mateDelivers, d => d.state._tag === 'Open')
            const reworkObligations = deriveActiveReworks(mateDelivers)
            const askQuestionById = yield* ws.store.getAskQuestionMap(Array.map(unresolvedFollowups, f => f.askId))
            const updatedAt = yield* ws.store.nowMillis

            const revision = yield* ws.store.appendAudit({
              verb: 'assignment.attach',
              mateId,
              trackId: activeTrack?.trackId,
              caller,
              payload: {
                binding: payload.binding,
                hasInstruction: payload.instruction !== undefined,
                modelSnapshot,
              },
            })

            const built = yield* buildAttachTransition({
              workspaceId,
              mate,
              activeTrack,
              auditSeq: revision,
              updatedAt,
              binding: payload.binding,
              instruction: payload.instruction,
              decisions,
              openAsks,
              unresolvedFollowups,
              openCoords,
              openDelivers,
              reworkObligations,
              askQuestionById,
            })
            yield* ws.store.upsertAssignment(built.assignment)
            if (built.wake !== undefined)
              yield* ws.store.insertWake(built.wake, { trackId: activeTrack?.trackId })
            yield* ws.store.invalidate(
              built.wake !== undefined
                ? ['assignments', 'wakes', 'audit']
                : ['assignments', 'audit'],
            )
            return {
              assignment: built.assignment,
              callbackHint: built.callbackHint,
              revision,
              ...(built.contextPack !== undefined
                ? { contextPack: built.contextPack }
                : {}),
              ...(built.wake !== undefined
                ? { wake: built.wake }
                : {}),
            }
          }),
        })
      }),
    ),
  )
})

export const handleAssignmentBindSession = Effect.fn('daemon/assignments/handleAssignmentBindSession')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentBindSessionPayload
}) {
  const { ws, mateId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const existingOpt = yield* ws.store.getAssignment(mateId)
      yield* authorizeMateUpdate(caller, mateId, false, existingOpt, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'assignment.bindSession',
        fingerprint: {
          caller: Option.getOrNull(caller),
          mateId,
          conversationId: payload.conversationId,
        },
        responseSchema: AssignmentBindSessionResponse,
        execute: Effect.gen(function* () {
          if (Option.isNone(existingOpt) || existingOpt.value.state._tag === 'Unbound') {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Mate ${mateId} has no active assignment to bind conversationId.`,
            })
          }
          const current = existingOpt.value
          const nextState = current.state._tag === 'Managed'
            ? current.state.handle.binding._tag === 'AgyCli'
              ? {
                  ...current.state,
                  handle: {
                    ...current.state.handle,
                    binding: {
                      ...current.state.handle.binding,
                      conversationId: payload.conversationId,
                    },
                  },
                }
              : undefined
            : current.state._tag === 'Companion' && current.state.binding._tag === 'AgyCli'
              ? {
                  _tag: 'Companion' as const,
                  binding: {
                    ...current.state.binding,
                    conversationId: payload.conversationId,
                  },
                }
              : undefined

          if (nextState === undefined) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: `assignment.bindSession is only supported for AgyCli bindings on mate ${mateId}.`,
            })
          }

          const newBinding = nextState._tag === 'Managed'
            ? nextState.handle.binding
            : nextState.binding
          const conflict = yield* ws.store.findActiveAssignmentConflict(newBinding)
          if (Option.isSome(conflict) && conflict.value.mateId !== mateId) {
            return yield* Fault.make({
              code: 'CONFLICT',
              message: `AgyCli conversationId ${payload.conversationId} is already bound to active mate ${conflict.value.mateId}.`,
            })
          }

          const at = yield* ws.store.nowMillis
          const updated: Assignment = {
            ...current,
            state: nextState,
            updatedAt: at,
          }
          yield* ws.store.upsertAssignment(updated)
          const revision = yield* ws.store.appendAudit({
            verb: 'assignment.bindSession',
            mateId,
            caller,
            payload: { conversationId: payload.conversationId },
          })
          yield* ws.store.invalidate(['assignments', 'audit'])
          return { assignment: updated, revision }
        }),
      })
    }),
  )
})
