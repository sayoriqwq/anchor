import type { PresetResolver } from './presets'
import type { WorkspaceRuntime } from './workspaces'
import type { WorkspaceStore } from '@/storage/store'
import type { AppProvisionPort, ManagedLifecyclePort } from '@/wake/ports'
import type {
  Assignment,
  AssignmentAttachPayload,
  AssignmentBindSessionPayload,
  AssignmentDispatchPayload,
  AssignmentHandoverPayload,
  AssignmentTarget,
  Caller,
  DispatchInput,
  HostBinding,
  Id,
  ManagedCliHandle,
  MateId,
  PresetModelSnapshot,
  Text,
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

interface PreparedTarget {
  readonly target: AssignmentTarget
  readonly binding: HostBinding
  readonly markTransferred: () => void
}

function isAppPreset(preset: Option.Option<PresetModelSnapshot>): preset is Option.Some<PresetModelSnapshot> {
  return Option.isSome(preset)
    && (preset.value.host === 'CodexApp' || preset.value.host === 'AntigravityApp')
}

function acquireCheckedResource<T>(
  store: WorkspaceStore,
  prepare: Effect.Effect<T, Fault>,
  bindingOf: (value: T) => HostBinding,
  cleanup: (value: T) => Effect.Effect<void, Fault>,
  label: string,
) {
  return Effect.acquireRelease(
    prepare.pipe(
      Effect.map(value => ({ value, transferred: false })),
    ),
    state =>
      state.transferred
        ? Effect.void
        : store
            .findActiveAssignmentBySession(hostSessionKey(bindingOf(state.value)))
            .pipe(
              Effect.flatMap(activeOwner =>
                Option.isSome(activeOwner)
                  ? Effect.void
                  : cleanup(state.value).pipe(
                      Effect.tapError(err => Effect.logWarning(`Failed to clean up prepared ${label} after abort: ${err.message}`)),
                      Effect.orElseSucceed(() => undefined),
                    ),
              ),
              Effect.tapError(err =>
                Effect.logWarning(
                  `Skipped cleaning up prepared ${label} after abort because active-session lookup failed: ${err.message}`,
                ),
              ),
              Effect.orElseSucceed(() => undefined),
            ),
  )
}

const acquireProvisionedTarget = Effect.fn('daemon/assignments/acquireProvisionedTarget')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly instruction: Text
  readonly preset?: Id | undefined
  readonly verbLabel: string
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
  readonly appProvisionOpt: Option.Option<AppProvisionPort>
  readonly presetResolver: PresetResolver
}): Effect.fn.Return<PreparedTarget, Fault, import('effect').Scope.Scope> {
  const presetOpt = input.preset !== undefined
    ? yield* input.presetResolver.getPreset(input.preset)
    : Option.none<PresetModelSnapshot>()

  if (isAppPreset(presetOpt)) {
    if (Option.isNone(input.appProvisionOpt)) {
      return yield* Fault.make({
        code: 'UNAVAILABLE',
        message: `${input.verbLabel} for ${presetOpt.value.host} requires a configured AppProvisionPort.`,
      })
    }
    const provision = input.appProvisionOpt.value
    const activeTrackOpt = yield* input.ws.store.getActiveTrackByMate(input.mateId)
    const title = Option.isSome(activeTrackOpt)
      ? `[Anchor] ${input.mateId}: ${activeTrackOpt.value.title}`
      : `[Anchor] ${input.mateId}`
    const state = yield* acquireCheckedResource<HostBinding>(
      input.ws.store,
      provision.prepare({
        workspaceId: input.workspaceId,
        workspaceRoot: input.ws.rootPath,
        mateId: input.mateId,
        title,
        preset: presetOpt.value,
      }),
      binding => binding,
      binding => provision.abort(binding),
      'app session',
    )
    return {
      target: { _tag: 'Companion', binding: state.value },
      binding: state.value,
      markTransferred: () => {
        state.transferred = true
      },
    }
  }

  if (Option.isNone(input.lifecycleOpt)) {
    return yield* Fault.make({
      code: 'UNAVAILABLE',
      message: `${input.verbLabel} requires a configured ManagedLifecyclePort.`,
    })
  }
  const lifecycle = input.lifecycleOpt.value
  const dispatchInput: DispatchInput = input.preset !== undefined
    ? { mateId: input.mateId, instruction: input.instruction, preset: input.preset }
    : { mateId: input.mateId, instruction: input.instruction }
  const state = yield* acquireCheckedResource<ManagedCliHandle>(
    input.ws.store,
    lifecycle.prepare(dispatchInput),
    handle => handle.binding,
    handle => lifecycle.release(handle),
    'managed handle',
  )
  return {
    target: input.preset !== undefined
      ? { _tag: 'Managed', handle: state.value, preset: input.preset }
      : { _tag: 'Managed', handle: state.value },
    binding: state.value.binding,
    markTransferred: () => {
      state.transferred = true
    },
  }
})

export const handleAssignmentDispatch = Effect.fn('daemon/assignments/handleAssignmentDispatch')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentDispatchPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
  readonly appProvisionOpt: Option.Option<AppProvisionPort>
  readonly presetResolver: PresetResolver
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt, appProvisionOpt, presetResolver } = input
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

  const prepared = yield* acquireProvisionedTarget({
    ws,
    workspaceId,
    mateId,
    instruction: payload.instruction,
    preset: payload.preset,
    verbLabel: 'assignment.dispatch',
    lifecycleOpt,
    appProvisionOpt,
    presetResolver,
  })
  const dispatchTarget = prepared.target
  const targetBinding = prepared.binding
  const modelSnapshot = yield* presetResolver.resolveForBinding(targetBinding, payload.preset)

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
          const conflictingOwner = yield* ws.store.findActiveAssignmentConflict(targetBinding)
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
              binding: targetBinding,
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
            target: dispatchTarget,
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
              prepared.markTransferred()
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
  readonly appProvisionOpt: Option.Option<AppProvisionPort>
  readonly presetResolver: PresetResolver
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt, appProvisionOpt, presetResolver } = input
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

  let prepared: PreparedTarget | undefined
  let resolvedTarget: AssignmentTarget
  if (payload.target._tag === 'Managed') {
    prepared = yield* acquireProvisionedTarget({
      ws,
      workspaceId,
      mateId,
      instruction: payload.instruction,
      preset: payload.target.preset,
      verbLabel: 'Managed handover',
      lifecycleOpt,
      appProvisionOpt,
      presetResolver,
    })
    resolvedTarget = prepared.target
  }
  else {
    resolvedTarget = { _tag: 'Companion', binding: payload.target.binding }
  }

  const targetBinding = resolvedTarget._tag === 'Managed'
    ? resolvedTarget.handle.binding
    : resolvedTarget.binding
  const presetName = payload.target._tag === 'Managed'
    ? payload.target.preset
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
                  owned.markTransferred()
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
