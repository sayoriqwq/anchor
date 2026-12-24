import type { WorkspaceRuntime } from './workspaces'
import type { ManagedLifecyclePort } from '@/wake/ports'
import type {
  Assignment,
  AssignmentUnbindPayload,
  Caller,
  ManagedCliHandle,
  MateEndPayload,
  MateId,
  OpId,
  RuntimeResetPayload,
  TrackId,
  TrackRetirePayload,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { authorizeControlWrite, authorizeNonNoticeCaller } from '@/core/auth'
import { computeTrackRetireBlockers, validateMateEnd, validateTrackRetire } from '@/core/delivers'
import { firstmateStationKey, mateStationKey } from '@/core/keys'
import { withStationLock } from '@/wake/dispatcher'
import {
  AssignmentUnbindResponse,
  Fault,
  Id as IdSchema,
  MateEndResponse,
  Nat,
  RuntimeResetResponse,
  Text,
  TrackRetireResponse,
} from '@/wire'

const decodeNat = Schema.decodeEffect(Nat)
const decodeId = Schema.decodeEffect(IdSchema)
const decodeText = Schema.decodeEffect(Text)

const releaseManagedHandleOrNotice = Effect.fn('daemon/retire/releaseManagedHandleOrNotice')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly opId: OpId
  readonly handle: ManagedCliHandle
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  if (Option.isNone(input.lifecycleOpt))
    return { releasedHandle: false, cleanupFailedNoticeId: undefined } as const

  const exit = yield* Effect.exit(input.lifecycleOpt.value.release(input.handle))
  if (exit._tag === 'Success')
    return { releasedHandle: true, cleanupFailedNoticeId: undefined } as const

  const noticeId = yield* decodeId(`cleanup-failed-${input.mateId}-${input.opId}`).pipe(
    Effect.catch(() => decodeId(`cleanup-failed-${input.mateId}`)),
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const kind = yield* decodeText('cleanup_failed').pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const summary = yield* decodeText(
    `Managed handle cleanup failed for mate ${input.mateId}; close residual session manually.`,
  ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))
  const evidence = yield* decodeText(String(exit.cause)).pipe(
    Effect.catch(() => decodeText('release_failed')),
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  yield* input.ws.store.withWriteTx(
    Effect.gen(function* () {
      const inserted = yield* input.ws.store.insertNoticeIdempotent({
        noticeId,
        workspace: input.workspaceId,
        kind,
        summary,
        evidence,
      })
      if (!inserted.duplicate)
        yield* input.ws.store.invalidate(['notices'])
    }),
  )
  return { releasedHandle: false, cleanupFailedNoticeId: noticeId } as const
})

export const handleTrackRetireCheck = Effect.fn('daemon/retire/handleTrackRetireCheck')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
}) {
  const { ws, trackId } = input
  return yield* ws.store.withReadSnapshot(
    Effect.gen(function* () {
      const trackOpt = yield* ws.store.getTrack(trackId)
      if (Option.isNone(trackOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Track ${trackId} not found.` })
      const revision = yield* ws.store.getRevision()
      const openAsks = yield* ws.store.listOpenAsksByTrack(trackId)
      const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsByTrack(trackId)
      const openCoords = yield* ws.store.listOpenCoordsByTrack(trackId)
      const trackDelivers = yield* ws.store.listDeliversByTrack(trackId)
      const blockers = trackOpt.value.status === 'retired'
        ? ['track is already retired']
        : computeTrackRetireBlockers({
            openAsks,
            unresolvedFollowups,
            openCoords,
            trackDelivers,
          })
      return {
        trackId,
        canRetire: blockers.length === 0,
        revision,
        blockers,
      }
    }),
  )
})

export const handleTrackRetire = Effect.fn('daemon/retire/handleTrackRetire')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly trackId: TrackId
  readonly caller: Option.Option<Caller>
  readonly payload: TrackRetirePayload
}) {
  const { ws, trackId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'track.retire')

      const trackOpt = yield* ws.store.getTrack(trackId)
      if (Option.isNone(trackOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Track ${trackId} not found.` })
      if (resolvedCaller._tag === 'Mate' && resolvedCaller.mateId !== trackOpt.value.mateId) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Mate ${resolvedCaller.mateId} cannot retire track ${trackId} owned by ${trackOpt.value.mateId}.`,
        })
      }
      const ownerAssignment = yield* ws.store.getAssignment(trackOpt.value.mateId)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'track.retire',
        fingerprint: {
          caller: resolvedCaller,
          trackId,
          expectedRevision: payload.expectedRevision,
        },
        responseSchema: TrackRetireResponse,
        execute: Effect.gen(function* () {
          const currentRevision = yield* ws.store.getRevision()
          const openAsks = yield* ws.store.listOpenAsksByTrack(trackId)
          const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsByTrack(trackId)
          const openCoords = yield* ws.store.listOpenCoordsByTrack(trackId)
          const trackDelivers = yield* ws.store.listDeliversByTrack(trackId)

          const retiredTrack = yield* validateTrackRetire({
            caller,
            track: trackOpt,
            trackId,
            ownerAssignment,
            activeLeaseGen: activeLease,
            currentRevision,
            expectedRevision: payload.expectedRevision,
            openAsks,
            unresolvedFollowups,
            openCoords,
            trackDelivers,
          })

          yield* ws.store.retireTrackRow(trackId)
          const clearedCount = yield* ws.store.deleteObsoleteTrackWakes(trackId)
          const clearedWakes = yield* decodeNat(clearedCount).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          const revision = yield* ws.store.appendAudit({
            verb: 'track.retire',
            mateId: retiredTrack.mateId,
            trackId,
            caller,
            payload: {
              expectedRevision: payload.expectedRevision,
              clearedWakes,
            },
          })
          yield* ws.store.invalidate(['tracks', 'wakes', 'audit'])
          return { track: retiredTrack, clearedWakes, revision }
        }),
      })
    }),
  )
})

export const handleAssignmentUnbind = Effect.fn('daemon/retire/handleAssignmentUnbind')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: AssignmentUnbindPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt } = input
  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    reason: payload.reason,
  }

  const txResult = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        let freshHandle: ManagedCliHandle | undefined
        const response = yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'assignment.unbind',
          fingerprint,
          responseSchema: AssignmentUnbindResponse,
          execute: Effect.gen(function* () {
            const existingOpt = yield* ws.store.getAssignment(mateId)
            if (Option.isNone(existingOpt)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Mate ${mateId} has no assignment to unbind.`,
              })
            }
            const existing = existingOpt.value
            if (existing.state._tag === 'Unbound') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${mateId} assignment is already Unbound.`,
              })
            }
            const presence = yield* ws.presence.get(mateStationKey(mateId))
            if (existing.state._tag === 'Managed' && presence.status === 'busy') {
              return yield* Fault.make({
                code: 'CONFLICT',
                message: `Refusing to unbind busy managed mate ${mateId}; wait for idle.`,
              })
            }

            const managedHandle = existing.state._tag === 'Managed'
              ? existing.state.handle
              : undefined
            const at = yield* ws.store.nowMillis
            const unbound: Assignment = {
              mateId,
              generation: existing.generation,
              state: { _tag: 'Unbound', reason: payload.reason },
              updatedAt: at,
            }
            yield* ws.store.upsertAssignment(unbound)
            yield* ws.store.deleteWakesByMateAndGen(mateId, existing.generation)
            const revision = yield* ws.store.appendAudit({
              verb: 'assignment.unbind',
              mateId,
              caller,
              payload: { generation: existing.generation, reason: payload.reason },
            })
            yield* ws.store.invalidate(['assignments', 'wakes', 'audit'])
            if (managedHandle !== undefined) {
              yield* ws.store.afterCommit(
                Effect.sync(() => {
                  freshHandle = managedHandle
                }),
              )
            }
            return {
              assignment: unbound,
              releasedHandle: false,
              revision,
            }
          }),
        })
        return {
          response,
          getFreshHandle: () => freshHandle,
        } as const
      }),
    ),
  )

  const handleToRelease = txResult.getFreshHandle()
  if (handleToRelease === undefined)
    return txResult.response

  const releaseResult = yield* releaseManagedHandleOrNotice({
    ws,
    workspaceId,
    mateId,
    opId: payload.opId,
    handle: handleToRelease,
    lifecycleOpt,
  })
  return {
    ...txResult.response,
    releasedHandle: releaseResult.releasedHandle,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }
})

export const handleMateEnd = Effect.fn('daemon/retire/handleMateEnd')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly caller: Option.Option<Caller>
  readonly payload: MateEndPayload
  readonly lifecycleOpt: Option.Option<ManagedLifecyclePort>
}) {
  const { ws, workspaceId, mateId, caller, payload, lifecycleOpt } = input
  const fingerprint = {
    caller: Option.getOrNull(caller),
    mateId,
    reason: payload.reason,
  }

  const txResult = yield* withStationLock(
    ws.stationLocks,
    mateStationKey(mateId),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        let freshHandle: ManagedCliHandle | undefined
        const response = yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'mate.end',
          fingerprint,
          responseSchema: MateEndResponse,
          execute: Effect.gen(function* () {
            const mateOpt = yield* ws.store.getMate(mateId)
            const activeTrack = yield* ws.store.getActiveTrackByMate(mateId)
            const openAsks = yield* ws.store.listOpenAsksForMate(mateId)
            const unresolvedFollowups = yield* ws.store.listUnresolvedFollowupsForMate(mateId)
            const openCoords = yield* ws.store.listOpenCoordsForMate(mateId)
            const mateDelivers = yield* ws.store.listDeliversByMate(mateId)

            const endedMate = yield* validateMateEnd({
              caller,
              activeLeaseGen: activeLease,
              mate: mateOpt,
              mateId,
              activeTrack,
              openAsks,
              unresolvedFollowups,
              openCoords,
              mateDelivers,
            })

            const existingAssign = yield* ws.store.getAssignment(mateId)
            let managedHandle: ManagedCliHandle | undefined
            if (Option.isSome(existingAssign) && existingAssign.value.state._tag !== 'Unbound') {
              if (existingAssign.value.state._tag === 'Managed') {
                const presence = yield* ws.presence.get(mateStationKey(mateId))
                if (presence.status === 'busy') {
                  return yield* Fault.make({
                    code: 'CONFLICT',
                    message: `Refusing to end busy managed mate ${mateId}; wait for idle.`,
                  })
                }
                managedHandle = existingAssign.value.state.handle
              }
              const at = yield* ws.store.nowMillis
              yield* ws.store.upsertAssignment({
                mateId,
                generation: existingAssign.value.generation,
                state: { _tag: 'Unbound', reason: payload.reason },
                updatedAt: at,
              })
            }

            yield* ws.store.updateMate(endedMate)
            yield* ws.store.deleteWakesByMate(mateId)
            const revision = yield* ws.store.appendAudit({
              verb: 'mate.end',
              mateId,
              caller,
              payload: { reason: payload.reason },
            })
            yield* ws.store.invalidate([
              'mates',
              'assignments',
              'wakes',
              'audit',
            ])
            if (managedHandle !== undefined) {
              yield* ws.store.afterCommit(
                Effect.sync(() => {
                  freshHandle = managedHandle
                }),
              )
            }
            return {
              mate: endedMate,
              releasedHandle: false,
              revision,
            }
          }),
        })
        return {
          response,
          getFreshHandle: () => freshHandle,
        } as const
      }),
    ),
  )

  const handleToRelease = txResult.getFreshHandle()
  if (handleToRelease === undefined)
    return txResult.response

  const releaseResult = yield* releaseManagedHandleOrNotice({
    ws,
    workspaceId,
    mateId,
    opId: payload.opId,
    handle: handleToRelease,
    lifecycleOpt,
  })
  return {
    ...txResult.response,
    releasedHandle: releaseResult.releasedHandle,
    ...(releaseResult.cleanupFailedNoticeId !== undefined
      ? { cleanupFailedNoticeId: releaseResult.cleanupFailedNoticeId }
      : {}),
  }
})

export const handleRuntimeReset = Effect.fn('daemon/retire/handleRuntimeReset')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: RuntimeResetPayload
}) {
  const { ws, caller, payload } = input
  return yield* withStationLock(
    ws.stationLocks,
    firstmateStationKey(),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLease = yield* ws.store.getActiveLease()
        yield* authorizeControlWrite(caller, activeLease)

        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'runtime.reset',
          fingerprint: {
            caller: Option.getOrNull(caller),
          },
          responseSchema: RuntimeResetResponse,
          execute: Effect.gen(function* () {
            const clearedLease = yield* ws.store.deleteLease()
            const { clearedQueuedCount, preservedUnknownChecks } = yield* ws.store.deleteNormalQueuedWakes()
            const clearedQueuedWakes = yield* decodeNat(clearedQueuedCount).pipe(
              Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
            )
            const revision = yield* ws.store.appendAudit({
              verb: 'runtime.reset',
              caller,
              payload: {
                clearedLease,
                clearedQueuedWakes,
                preservedUnknownCheckIds: Array.map(preservedUnknownChecks, w => w.wakeId),
              },
            })
            yield* ws.store.invalidate(['leases', 'wakes', 'audit'])
            return {
              clearedLease,
              clearedQueuedWakes,
              preservedUnknownChecks,
              revision,
            }
          }),
        })
      }),
    ),
  )
})
