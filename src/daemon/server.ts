import type { WorkspaceRuntime } from './workspaces'
import type { WorkspaceStore } from '@/storage/store'
import type { ManagedLifecyclePort } from '@/wake/ports'
import type {
  AnchorRuntimePaths,
  AnchorSseEvent,
  AssignmentTarget,
  DispatchInput,
  Generation,
  ManagedCliHandle,
  Text,
  TrackId,
  WakeId,
  WakeJob,
  WorkspaceId,
  WorkspaceTrackView,
} from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from 'node:http'
import { pid } from 'node:process'
import { NodeHttpServer, NodeServices } from '@effect/platform-node'
import { Array, Context, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { Headers, HttpRouter, HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import {
  authorizeControlWrite,
  authorizeEventSubscription,
  authorizeNoticeEmit,
  authorizeTrackSummaryWrite,
  authorizeWakeDone,
  authorizeWakeDoneAbsent,
} from '@/core/auth'
import { derivePendingProjections } from '@/core/context-pack'
import { hostSessionKey, mateStationKey } from '@/core/keys'
import {
  buildDispatchTransition,
  buildHandoverTransition,
  prepareTrackOpen,
  prepareTrackSummary,
  validateDispatchPreconditions,
  validateHandoverPreconditions,
} from '@/core/transitions'
import { acquireExclusiveSqliteLock, ALL_REACTIVITY_TOPICS, reactivityKey } from '@/storage/store'
import { claimNextWakeSerialized, withStationLock } from '@/wake/dispatcher'
import {
  AnchorDaemonApi,
  AssignmentDispatchResponse,
  AssignmentHandoverResponse,
  CALLER_HEADER,
  CallerAuth,
  CurrentCaller,
  decodeCallerHeader,
  Fault,
  Nat,
  Text as TextSchema,
  TrackOpenResponse,
  TrackSummaryResponse,
  WakeDoneResponse,
} from '@/wire'
import { layerWorkspaceRegistry, WorkspaceRegistry } from './workspaces'

class DaemonRuntimeInfo extends Context.Service<
  DaemonRuntimeInfo,
  { readonly socketPath: string }
>()('anchor/daemon/server/DaemonRuntimeInfo') {}

class ManagedLifecycleService extends Context.Service<
  ManagedLifecycleService,
  Option.Option<ManagedLifecyclePort>
>()('anchor/daemon/server/ManagedLifecycleService') {}

const decodeNat = Schema.decodeEffect(Nat)
const decodeText = Schema.decodeEffect(TextSchema)
const activeDaemonLocks = new Set<string>()

const acquireDaemonLock = Effect.fn('daemon/server/acquireDaemonLock')(function* (paths: AnchorRuntimePaths) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(paths.runtimeDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to create runtime dir: ${err.message}` })),
  )

  const lockKey = path.resolve(paths.lockPath)
  yield* Effect.acquireRelease(
    Effect.suspend(() => {
      if (activeDaemonLocks.has(lockKey)) {
        return Effect.fail(
          Fault.make({
            code: 'CONFLICT',
            message: `Anchor daemon is already running in this process (${lockKey}).`,
          }),
        )
      }
      activeDaemonLocks.add(lockKey)
      return Effect.succeed(lockKey)
    }),
    key =>
      Effect.sync(() => {
        activeDaemonLocks.delete(key)
      }),
  )

  const currentPid = yield* decodeNat(pid).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* acquireExclusiveSqliteLock(paths.lockPath, currentPid)
  yield* fs.chmod(paths.lockPath, 0o600).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to chmod daemon lock 0600: ${err.message}` })),
  )

  yield* Effect.acquireRelease(
    fs.remove(paths.socketPath, { force: true }).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Failed to clear stale socket ${paths.socketPath}: ${err.message}`,
          }),
      ),
    ),
    () => fs.remove(paths.socketPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
  )
})

const CallerAuthLive = Layer.succeed(
  CallerAuth,
  CallerAuth.of(httpEffect =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const rawHeader = Option.getOrUndefined(Headers.get(request.headers, CALLER_HEADER))
      const caller = yield* decodeCallerHeader(rawHeader)
      return yield* Effect.provideService(httpEffect, CurrentCaller, caller)
    }),
  ),
)

const drainStationWakes = Effect.fn('daemon/server/drainStationWakes')(function* (
  ws: WorkspaceRuntime,
  sub: {
    readonly trackId: TrackId
    readonly generation: Generation
    readonly sessionFile: Text
  },
  claimedIds: Set<WakeId>,
) {
  const key = mateStationKey(sub.trackId)
  const claimed: Array<WakeJob> = []
  while (true) {
    const next = yield* claimNextWakeSerialized(ws.stationLocks, ws.store, key, {
      expectedGeneration: sub.generation,
      requireActivePiBinding: sub,
      onCommitted: (job) => {
        claimedIds.add(job.wakeId)
      },
    })
    if (Option.isNone(next))
      break
    claimed.push(next.value)
  }
  return claimed
})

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

const acquireManagedHandle = Effect.fn('daemon/server/acquireManagedHandle')(function* (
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

const RestHandlersLive = HttpApiBuilder.group(
  AnchorDaemonApi,
  'rest',
  Effect.fn(function* (handlers) {
    const registry = yield* WorkspaceRegistry
    const runtimeInfo = yield* DaemonRuntimeInfo
    const lifecycleOpt = yield* ManagedLifecycleService

    return handlers.handleAll({
      status: () =>
        Effect.gen(function* () {
          const currentPid = yield* decodeNat(pid).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          return {
            version: 'v1' as const,
            ok: true as const,
            pid: currentPid,
            socketPath: runtimeInfo.socketPath,
          }
        }),

      workspaceOpen: ({ payload }) => registry.openWorkspace(payload.rootPath),

      view: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withReadSnapshot(
              Effect.gen(function* () {
                const revision = yield* ws.store.getRevision()
                const tracks = yield* ws.store.listTracks()
                const assignments = yield* ws.store.listAssignments()
                const notices = yield* ws.store.listNotices()
                const assignmentByTrack = new Map(Array.map(assignments, a => [a.trackId, a] as const))

                const trackViews: Array<WorkspaceTrackView> = []
                for (const track of tracks) {
                  if (track.status === 'retired')
                    continue
                  const pendings = yield* ws.store.listPendings(track.trackId)
                  const { openPendings, pendingReworks } = derivePendingProjections(pendings)
                  const wakes = yield* ws.store.listWakesByTrack(track.trackId)
                  const assignment = assignmentByTrack.get(track.trackId)
                  trackViews.push(
                    assignment !== undefined
                      ? {
                          track,
                          assignment,
                          openPendings,
                          pendingReworks,
                          wakes,
                        }
                      : {
                          track,
                          openPendings,
                          pendingReworks,
                          wakes,
                        },
                  )
                }

                return {
                  workspaceId: params.workspaceId,
                  revision,
                  tracks: trackViews,
                  notices,
                }
              }),
            )
          }),
        ),

      trackOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                yield* authorizeControlWrite(caller, activeLease)
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'track.open',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    trackId: payload.trackId,
                    title: payload.title,
                    standing: payload.standing,
                    summary: payload.summary ?? null,
                  },
                  responseSchema: TrackOpenResponse,
                  execute: Effect.gen(function* () {
                    const existing = yield* ws.store.getTrack(payload.trackId)
                    const track = yield* prepareTrackOpen({
                      trackId: payload.trackId,
                      title: payload.title,
                      standing: payload.standing,
                      summary: payload.summary,
                      existing,
                    })
                    yield* ws.store.insertTrack(track)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'track.open',
                      trackId: track.trackId,
                      caller,
                      payload: track,
                    })
                    yield* ws.store.invalidate(['tracks', 'audit'])
                    return { track, revision }
                  }),
                })
              }),
            )
          }),
        ),

      trackSummary: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const currentAssignment = yield* ws.store.getAssignment(params.trackId)
                const activeLease = yield* ws.store.getActiveLease()
                yield* authorizeTrackSummaryWrite(caller, params.trackId, currentAssignment, activeLease)
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'track.summary',
                  fingerprint: {
                    caller: Option.getOrNull(caller),
                    trackId: params.trackId,
                    summary: payload.summary,
                  },
                  responseSchema: TrackSummaryResponse,
                  execute: Effect.gen(function* () {
                    const existingTrack = yield* ws.store.getTrack(params.trackId)
                    const updatedTrack = yield* prepareTrackSummary({
                      track: existingTrack,
                      trackId: params.trackId,
                      summary: payload.summary,
                    })
                    yield* ws.store.updateTrackSummary(params.trackId, payload.summary)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'track.summary',
                      trackId: params.trackId,
                      caller,
                      payload: { summary: payload.summary },
                    })
                    yield* ws.store.invalidate(['tracks', 'audit'])
                    return { track: updatedTrack, revision }
                  }),
                })
              }),
            )
          }),
        ),

      assignmentDispatch: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            const activeLease = yield* ws.store.getActiveLease()
            yield* authorizeControlWrite(caller, activeLease)

            const fingerprint = {
              caller: Option.getOrNull(caller),
              trackId: params.trackId,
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

            const preTrack = yield* ws.store.getTrack(params.trackId)
            const preAssignment = yield* ws.store.getAssignment(params.trackId)
            const preExit = yield* Effect.exit(
              validateDispatchPreconditions({
                track: preTrack,
                trackId: params.trackId,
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

            if (Option.isNone(lifecycleOpt)) {
              return yield* Fault.make({
                code: 'UNAVAILABLE',
                message: 'assignment.dispatch requires a configured ManagedLifecyclePort.',
              })
            }
            const lifecycle = lifecycleOpt.value
            const dispatchInput: DispatchInput = payload.preset !== undefined
              ? { trackId: params.trackId, instruction: payload.instruction, preset: payload.preset }
              : { trackId: params.trackId, instruction: payload.instruction }
            const prepared = yield* acquireManagedHandle(ws.store, lifecycle, dispatchInput)
            const sessionKey = hostSessionKey(prepared.handle.binding)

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
                    const trackOpt = yield* ws.store.getTrack(params.trackId)
                    const existingAssignment = yield* ws.store.getAssignment(params.trackId)
                    const conflictingOwner = yield* ws.store.findActiveAssignmentBySession(sessionKey)
                    const track = yield* validateDispatchPreconditions({
                      track: trackOpt,
                      trackId: params.trackId,
                      existingAssignment,
                      conflictingSessionOwner: conflictingOwner,
                    })
                    const decisions = yield* ws.store.listDecisions(params.trackId)
                    const pendings = yield* ws.store.listPendings(params.trackId)
                    const updatedAt = yield* ws.store.nowMillis()
                    const revision = yield* ws.store.appendAudit({
                      verb: 'assignment.dispatch',
                      trackId: params.trackId,
                      caller,
                      payload: {
                        instruction: payload.instruction,
                        binding: prepared.handle.binding,
                        preset: payload.preset ?? null,
                      },
                    })
                    const built = yield* buildDispatchTransition({
                      workspaceId: params.workspaceId,
                      track,
                      auditSeq: revision,
                      updatedAt,
                      instruction: payload.instruction,
                      handle: prepared.handle,
                      preset: payload.preset,
                      decisions,
                      pendings,
                    })
                    yield* ws.store.upsertAssignment(built.assignment)
                    yield* ws.store.insertWake(built.wake)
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
          }),
        ),

      assignmentHandover: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            const activeLease = yield* ws.store.getActiveLease()
            yield* authorizeControlWrite(caller, activeLease)

            const fingerprint = {
              caller: Option.getOrNull(caller),
              trackId: params.trackId,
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

            const preTrack = yield* ws.store.getTrack(params.trackId)
            const preAssignment = yield* ws.store.getAssignment(params.trackId)
            const preExit = yield* Effect.exit(
              validateHandoverPreconditions({
                track: preTrack,
                trackId: params.trackId,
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
              if (Option.isNone(lifecycleOpt)) {
                return yield* Fault.make({
                  code: 'UNAVAILABLE',
                  message: 'Managed handover requires a configured ManagedLifecyclePort.',
                })
              }
              const lifecycle = lifecycleOpt.value
              const dispatchInput: DispatchInput = payload.target.preset !== undefined
                ? { trackId: params.trackId, instruction: payload.instruction, preset: payload.target.preset }
                : { trackId: params.trackId, instruction: payload.instruction }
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
            const sessionKey = hostSessionKey(targetBinding)

            return yield* withStationLock(
              ws.stationLocks,
              mateStationKey(params.trackId),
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
                      const trackOpt = yield* ws.store.getTrack(params.trackId)
                      const existingAssignment = yield* ws.store.getAssignment(params.trackId)
                      const conflictingOwner = yield* ws.store.findActiveAssignmentBySession(sessionKey)
                      const { track, previousAssignment } = yield* validateHandoverPreconditions({
                        track: trackOpt,
                        trackId: params.trackId,
                        expectedGeneration: payload.expectedGeneration,
                        existingAssignment,
                        conflictingSessionOwner: conflictingOwner,
                      })
                      const previousWakes = yield* ws.store.listWakesWithNotesByTrack(params.trackId)
                      const decisions = yield* ws.store.listDecisions(params.trackId)
                      const pendings = yield* ws.store.listPendings(params.trackId)
                      const updatedAt = yield* ws.store.nowMillis()
                      const revision = yield* ws.store.appendAudit({
                        verb: 'assignment.handover',
                        trackId: params.trackId,
                        caller,
                        payload: {
                          previousGeneration: previousAssignment.generation,
                          target: resolvedTarget,
                          instruction: payload.instruction,
                        },
                      })
                      const built = yield* buildHandoverTransition({
                        workspaceId: params.workspaceId,
                        track,
                        previousGeneration: previousAssignment.generation,
                        previousWakes,
                        auditSeq: revision,
                        updatedAt,
                        instruction: payload.instruction,
                        target: resolvedTarget,
                        decisions,
                        pendings,
                      })
                      yield* ws.store.deleteWakesByTrackAndGen(params.trackId, previousAssignment.generation)
                      yield* ws.store.upsertAssignment(built.assignment)
                      yield* ws.store.insertWake(built.wake, built.handoverNotes)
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
          }),
        ),

      wakeDone: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const activeLease = yield* ws.store.getActiveLease()
                const wakeOpt = yield* ws.store.getWake(payload.wakeId)
                if (Option.isNone(wakeOpt)) {
                  const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
                    ? yield* ws.store.getAssignment(caller.value.trackId)
                    : Option.none()
                  yield* authorizeWakeDoneAbsent(caller, callerAssignment, activeLease)
                }
                else {
                  const wake = wakeOpt.value
                  const currentAssignment = wake.target._tag === 'Mate'
                    ? yield* ws.store.getAssignment(wake.target.trackId)
                    : Option.none()
                  yield* authorizeWakeDone(caller, wake, currentAssignment, activeLease)
                }

                const fingerprint = {
                  wakeId: payload.wakeId,
                  caller: Option.getOrNull(caller),
                }
                const cached = yield* ws.store.lookupOperation({
                  opId: payload.opId,
                  verb: 'wake.done',
                  fingerprint,
                  responseSchema: WakeDoneResponse,
                })
                if (Option.isSome(cached))
                  return cached.value

                if (Option.isNone(wakeOpt)) {
                  const revision = yield* ws.store.getRevision()
                  return { wakeId: payload.wakeId, cleared: false, revision }
                }

                const wake = wakeOpt.value
                return yield* ws.store.runIdempotent({
                  opId: payload.opId,
                  verb: 'wake.done',
                  fingerprint,
                  responseSchema: WakeDoneResponse,
                  execute: Effect.gen(function* () {
                    const cleared = yield* ws.store.deleteWake(wake.wakeId)
                    const revision = yield* ws.store.appendAudit({
                      verb: 'wake.done',
                      trackId: wake.target._tag === 'Mate'
                        ? wake.target.trackId
                        : undefined,
                      caller,
                      payload: { wakeId: wake.wakeId, cleared },
                    })
                    yield* ws.store.invalidate(['wakes', 'audit'])
                    return { wakeId: wake.wakeId, cleared, revision }
                  }),
                })
              }),
            )
          }),
        ),

      noticeEmit: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            yield* authorizeNoticeEmit(caller)
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* ws.store.withWriteTx(
              Effect.gen(function* () {
                const notice = payload.trackId !== undefined
                  ? {
                      noticeId: payload.noticeId,
                      workspace: params.workspaceId,
                      trackId: payload.trackId,
                      kind: payload.kind,
                      summary: payload.summary,
                      evidence: payload.evidence,
                    }
                  : {
                      noticeId: payload.noticeId,
                      workspace: params.workspaceId,
                      kind: payload.kind,
                      summary: payload.summary,
                      evidence: payload.evidence,
                    }
                const inserted = yield* ws.store.insertNoticeIdempotent(notice)
                if (!inserted.duplicate)
                  yield* ws.store.invalidate(['notices'])
                return inserted
              }),
            )
          }),
        ),
    })
  }),
)

const EventsHandlersLive = HttpApiBuilder.group(
  AnchorDaemonApi,
  'events',
  Effect.fn(function* (handlers) {
    const registry = yield* WorkspaceRegistry
    const reactivity = yield* Reactivity.Reactivity

    return handlers.handleAll({
      subscribe: ({ params, query }) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller
          const workspaceId: WorkspaceId = params.workspaceId

          // Guardrail 1: borrow workspace from RcMap strictly INSIDE Stream.unwrap
          // so the RcMap lease stays alive for the exact SSE stream lifetime.
          const stream = Stream.unwrap(
            Effect.gen(function* () {
              const ws = yield* registry.borrowWorkspace(workspaceId)
              const currentAssignment = query.trackId !== undefined
                ? yield* ws.store.getAssignment(query.trackId)
                : Option.none()
              const activeLease = yield* ws.store.getActiveLease()
              const mateSubscription = yield* authorizeEventSubscription(
                caller,
                query,
                currentAssignment,
                activeLease,
              )

              const claimedByThisStream = new Set<WakeId>()

              if (Option.isSome(mateSubscription)) {
                const sub = mateSubscription.value
                const disconnectReason = yield* decodeText('subscriber_disconnected_before_ack').pipe(
                  Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
                )
                yield* Effect.addFinalizer(() =>
                  withStationLock(
                    ws.stationLocks,
                    mateStationKey(sub.trackId),
                    ws.store.markSendingWakeIdsUnknown(
                      [...claimedByThisStream],
                      disconnectReason,
                      sub.generation,
                    ),
                  ).pipe(
                    Effect.provideService(Reactivity.Reactivity, reactivity),
                    Effect.tapError(err => Effect.logWarning(`SSE disconnect recovery failed: ${err.message}`)),
                    Effect.orElseSucceed(() => 0),
                  ),
                )
              }

              const watchedKeys = Array.map(ALL_REACTIVITY_TOPICS, topic =>
                reactivityKey(workspaceId, topic))
              let isFirst = true

              const eventsStream = Reactivity.stream(
                Effect.gen(function* () {
                  if (Option.isSome(mateSubscription)) {
                    const sub = mateSubscription.value
                    const preAssignment = yield* ws.store.getAssignment(sub.trackId)
                    const preLease = yield* ws.store.getActiveLease()
                    yield* authorizeEventSubscription(caller, query, preAssignment, preLease)
                  }

                  const revision = yield* ws.store.getRevision()
                  const out: Array<AnchorSseEvent> = []
                  if (isFirst) {
                    isFirst = false
                    out.push({ _tag: 'Connected', workspaceId, revision })
                  }
                  else {
                    out.push({
                      _tag: 'Invalidated',
                      workspaceId,
                      keys: Array.map(ALL_REACTIVITY_TOPICS, t => t),
                      revision,
                    })
                  }
                  if (Option.isSome(mateSubscription)) {
                    const sub = mateSubscription.value
                    const claimed = yield* drainStationWakes(ws, sub, claimedByThisStream)
                    if (claimed.length > 0) {
                      const postAssignment = yield* ws.store.getAssignment(sub.trackId)
                      const postLease = yield* ws.store.getActiveLease()
                      yield* authorizeEventSubscription(caller, query, postAssignment, postLease)
                    }
                    for (const job of claimed)
                      out.push({ _tag: 'WakeDispatch', workspaceId, job })
                  }
                  return out
                }),
                watchedKeys,
              ).pipe(
                Stream.provideService(Reactivity.Reactivity, reactivity),
                Stream.flatMap(Stream.fromIterable),
              )

              return eventsStream
            }),
          )

          return stream
        }),
    })
  }),
)

export interface StartAnchorDaemonOptions {
  readonly paths: AnchorRuntimePaths
  readonly lifecyclePort?: ManagedLifecyclePort | undefined
}

export function makeAnchorDaemonLayer(options: StartAnchorDaemonOptions) {
  const { paths } = options
  const ApiRoutes = HttpApiBuilder.layer(AnchorDaemonApi).pipe(
    Layer.provide([RestHandlersLive, EventsHandlersLive]),
    Layer.provide(CallerAuthLive),
    Layer.provide(layerWorkspaceRegistry({ workspacesFile: paths.workspacesFile })),
    Layer.provide(Layer.succeed(DaemonRuntimeInfo, { socketPath: paths.socketPath })),
    Layer.provide(
      Layer.succeed(
        ManagedLifecycleService,
        options.lifecyclePort !== undefined
          ? Option.some(options.lifecyclePort)
          : Option.none(),
      ),
    ),
  )

  const DaemonLockLayer = Layer.effectDiscard(acquireDaemonLock(paths))
  const HttpServerLayer = NodeHttpServer.layer(
    () => createServer({ requestTimeout: 0, headersTimeout: 60_000 }),
    { path: paths.socketPath, gracefulShutdownTimeout: '2 seconds' },
  )
  const ChmodSocketLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.chmod(paths.socketPath, 0o600).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to chmod socket 0600: ${err.message}` })),
      )
    }),
  )
  const SocketServerLayer = Layer.provideMerge(ChmodSocketLayer, HttpServerLayer).pipe(
    Layer.provide(DaemonLockLayer),
  )

  return HttpRouter.serve(ApiRoutes).pipe(
    Layer.provide(SocketServerLayer),
    Layer.provide(Reactivity.layer),
    Layer.provide(NodeServices.layer),
  )
}
