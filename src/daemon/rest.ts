import type { ManagedLifecyclePort } from '@/wake/ports'
import type { WorkspaceTrackView } from '@/wire'
import { pid } from 'node:process'
import { Array, Context, Effect, Layer, Option, Schema } from 'effect'
import { Headers, HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import {
  authorizeControlWrite,
  authorizeNoticeEmit,
  authorizeTrackSummaryWrite,
  authorizeWakeDone,
  authorizeWakeDoneAbsent,
} from '@/core/auth'
import { derivePendingProjections } from '@/core/context-pack'
import { prepareTrackOpen, prepareTrackSummary } from '@/core/transitions'
import {
  AnchorDaemonApi,
  CALLER_HEADER,
  CallerAuth,
  CurrentCaller,
  decodeCallerHeader,
  Fault,
  Nat,
  TrackOpenResponse,
  TrackSummaryResponse,
  WakeDoneResponse,
} from '@/wire'
import { handleAssignmentDispatch, handleAssignmentHandover } from './assignments'
import { WorkspaceRegistry } from './workspaces'

export class DaemonRuntimeInfo extends Context.Service<
  DaemonRuntimeInfo,
  { readonly socketPath: string }
>()('anchor/daemon/rest/DaemonRuntimeInfo') {}

export class ManagedLifecycleService extends Context.Service<
  ManagedLifecycleService,
  Option.Option<ManagedLifecyclePort>
>()('anchor/daemon/rest/ManagedLifecycleService') {}

const decodeNat = Schema.decodeEffect(Nat)

export const CallerAuthLive = Layer.succeed(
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

export const RestHandlersLive = HttpApiBuilder.group(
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
            return yield* handleAssignmentDispatch({
              ws,
              workspaceId: params.workspaceId,
              trackId: params.trackId,
              caller,
              payload,
              lifecycleOpt,
            })
          }),
        ),

      assignmentHandover: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentHandover({
              ws,
              workspaceId: params.workspaceId,
              trackId: params.trackId,
              caller,
              payload,
              lifecycleOpt,
            })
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
