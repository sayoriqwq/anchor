import type { WorkspaceRuntime } from './workspaces'
import type {
  AskCancelPayload,
  AskId,
  AskOpenPayload,
  AskReopenPayload,
  AskReplyPayload,
  Caller,
  CoordCancelPayload,
  CoordId,
  CoordOpenPayload,
  CoordRespondPayload,
  FollowupId,
  FollowupUpdatePayload,
  Id,
  LeaseAcquirePayload,
  LeaseReleasePayload,
  NoticeAckPayload,
  WakeSendPayload,
  WakeTarget,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import {
  authorizeAskCancel,
  authorizeAskOpen,
  authorizeAskReply,
  authorizeControlWrite,
  authorizeCoordCancel,
  authorizeCoordOpen,
  authorizeFollowupUpdate,
  authorizeNonNoticeCaller,
  authorizeWakeSend,
} from '@/core/auth'
import {
  prepareAskCancel,
  prepareAskOpen,
  prepareAskReopen,
  prepareAskReply,
  prepareCoordCancel,
  prepareCoordOpen,
  prepareCoordRespond,
  prepareFollowupUpdate,
  prepareVerticalWake,
} from '@/core/collaboration'
import { authorizeAndPrepareDecisionBatch } from '@/core/decisions'
import { firstmateStationKey } from '@/core/keys'
import { withStationLock } from '@/wake/dispatcher'
import {
  AskCancelResponse,
  AskOpenResponse,
  AskReopenResponse,
  AskReplyResponse,
  CoordCancelResponse,
  CoordOpenResponse,
  CoordRespondResponse,
  Fault,
  FollowupUpdateResponse,
  Generation,
  LeaseAcquireResponse,
  LeaseReleaseResponse,
  NoticeAckResponse,
  WakeSendResponse,
} from '@/wire'

const decodeGeneration = Schema.decodeEffect(Generation)

export const handleLeaseAcquire = Effect.fn('daemon/collaboration/handleLeaseAcquire')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: LeaseAcquirePayload
}) {
  const { ws, caller, payload } = input
  return yield* withStationLock(
    ws.stationLocks,
    firstmateStationKey(),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLeaseFull = yield* ws.store.getActiveLeaseFull()
        const activeLeaseGen = Option.map(activeLeaseFull, l => l.leaseGen)
        yield* authorizeControlWrite(caller, activeLeaseGen)

        const takeover = payload.takeover === true
        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'lease.acquire',
          fingerprint: {
            caller: Option.getOrNull(caller),
            holderId: payload.holderId,
            takeover,
          },
          responseSchema: LeaseAcquireResponse,
          execute: Effect.gen(function* () {
            if (Option.isSome(activeLeaseFull) && !takeover) {
              const current = activeLeaseFull.value
              const revision = yield* ws.store.getRevision()
              if (current.holderId === payload.holderId) {
                return {
                  lease: current,
                  acquired: true,
                  revision,
                }
              }
              return {
                lease: current,
                acquired: false,
                yieldedTo: current.holderId,
                revision,
              }
            }

            const previous = Option.getOrUndefined(activeLeaseFull)
            const at = yield* ws.store.nowMillis
            const revision = yield* ws.store.appendAudit({
              verb: previous !== undefined
                ? 'lease.takeover'
                : 'lease.acquire',
              caller,
              payload: {
                holderId: payload.holderId,
                takeover,
                previousHolderId: previous?.holderId ?? null,
                previousLeaseGen: previous?.leaseGen ?? null,
              },
            })
            const leaseGen = yield* decodeGeneration(revision).pipe(
              Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
            )
            const lease = {
              leaseGen,
              holderId: payload.holderId,
              acquiredAt: at,
            }
            if (previous !== undefined)
              yield* ws.store.deleteFirstmateWakesByGen(previous.leaseGen)
            yield* ws.store.upsertLease(lease)
            yield* ws.store.invalidate(['leases', 'wakes', 'audit'])
            return {
              lease,
              acquired: true,
              revision,
              ...(previous !== undefined
                ? { previousHolderId: previous.holderId }
                : {}),
            }
          }),
        })
      }),
    ),
  )
})

export const handleLeaseRelease = Effect.fn('daemon/collaboration/handleLeaseRelease')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: LeaseReleasePayload
}) {
  const { ws, caller, payload } = input
  return yield* withStationLock(
    ws.stationLocks,
    firstmateStationKey(),
    ws.store.withWriteTx(
      Effect.gen(function* () {
        const activeLeaseFull = yield* ws.store.getActiveLeaseFull()
        const activeLeaseGen = Option.map(activeLeaseFull, l => l.leaseGen)
        yield* authorizeControlWrite(caller, activeLeaseGen)

        return yield* ws.store.runIdempotent({
          opId: payload.opId,
          verb: 'lease.release',
          fingerprint: {
            caller: Option.getOrNull(caller),
          },
          responseSchema: LeaseReleaseResponse,
          execute: Effect.gen(function* () {
            if (Option.isNone(activeLeaseFull)) {
              const revision = yield* ws.store.getRevision()
              return { released: false, revision }
            }
            const released = yield* ws.store.deleteLease()
            yield* ws.store.deleteFirstmateWakesByGen(activeLeaseFull.value.leaseGen)
            const revision = yield* ws.store.appendAudit({
              verb: 'lease.release',
              caller,
              payload: {
                holderId: activeLeaseFull.value.holderId,
                leaseGen: activeLeaseFull.value.leaseGen,
              },
            })
            yield* ws.store.invalidate(['leases', 'wakes', 'audit'])
            return { released, revision }
          }),
        })
      }),
    ),
  )
})

export const handleAskOpen = Effect.fn('daemon/collaboration/handleAskOpen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly caller: Option.Option<Caller>
  readonly payload: AskOpenPayload
}) {
  const { ws, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const asker = yield* authorizeAskOpen(caller, callerAssignment, activeLease)
      if (asker._tag === 'Mate') {
        const mateOpt = yield* ws.store.getMate(asker.mateId)
        if (Option.isNone(mateOpt) || mateOpt.value.status === 'ended') {
          return yield* Fault.make({
            code: 'INVALID_STATE',
            message: `Mate ${asker.mateId} is not active.`,
          })
        }
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'ask.open',
        fingerprint: {
          caller: Option.getOrNull(caller),
          askId: payload.askId,
          trackId: payload.trackId ?? null,
          question: payload.question,
          options: payload.options ?? [],
        },
        responseSchema: AskOpenResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getAsk(payload.askId)
          const track = payload.trackId !== undefined
            ? yield* ws.store.getTrack(payload.trackId)
            : Option.none()
          const at = yield* ws.store.nowMillis
          const ask = yield* prepareAskOpen({
            askId: payload.askId,
            asker,
            track,
            trackId: payload.trackId,
            question: payload.question,
            options: payload.options,
            existing,
            at,
          })
          yield* ws.store.insertAsk(ask)
          const revision = yield* ws.store.appendAudit({
            verb: 'ask.open',
            mateId: asker._tag === 'Mate'
              ? asker.mateId
              : undefined,
            trackId: ask.trackId,
            caller,
            payload: ask,
          })
          yield* ws.store.invalidate(['asks', 'audit'])
          return { ask, revision }
        }),
      })
    }),
  )
})

export const handleAskReply = Effect.fn('daemon/collaboration/handleAskReply')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly askId: AskId
  readonly caller: Option.Option<Caller>
  readonly payload: AskReplyPayload
}) {
  const { ws, workspaceId, askId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'ask.reply')
      const askOpt = yield* ws.store.getAsk(askId)
      if (Option.isNone(askOpt)) {
        return yield* Fault.make({
          code: 'NOT_FOUND',
          message: `Ask ${askId} not found.`,
        })
      }
      const ask = askOpt.value
      const via = yield* authorizeAskReply(caller, ask, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'ask.reply',
        fingerprint: {
          caller: resolvedCaller,
          askId,
          expectedVersion: payload.expectedVersion,
          quote: payload.quote,
          origin: payload.origin ?? null,
          selectedOptionId: payload.selectedOptionId ?? null,
          followups: payload.followups ?? [],
          decisions: payload.decisions ?? [],
          wakeRequester: payload.wakeRequester ?? true,
        },
        responseSchema: AskReplyResponse,
        execute: Effect.gen(function* () {
          const targetAssignment = ask.asker._tag === 'Mate'
            ? yield* ws.store.getAssignment(ask.asker.mateId)
            : Option.none()
          const at = yield* ws.store.nowMillis
          const decisionsToRecord = (payload.decisions !== undefined && payload.decisions.length > 0)
            ? yield* authorizeAndPrepareDecisionBatch({
              caller,
              items: payload.decisions,
              callerAssignment,
              activeLeaseGen: activeLease,
              env: {
                getMate: ws.store.getMate,
                getTrack: ws.store.getTrack,
                getDecision: ws.store.getDecision,
              },
              at,
            })
            : []
          const revision = yield* ws.store.appendAudit({
            verb: 'ask.reply',
            mateId: ask.asker._tag === 'Mate'
              ? ask.asker.mateId
              : undefined,
            trackId: ask.trackId,
            caller,
            payload: {
              askId,
              via,
              quote: payload.quote,
              origin: payload.origin ?? null,
              selectedOptionId: payload.selectedOptionId ?? null,
              followupIds: Array.map(payload.followups ?? [], f => f.followupId),
              decisionIds: Array.map(decisionsToRecord, d => d.decisionId),
            },
          })

          const prepared = yield* prepareAskReply({
            workspaceId,
            ask,
            caller: resolvedCaller,
            via,
            expectedVersion: payload.expectedVersion,
            quote: payload.quote,
            origin: payload.origin,
            selectedOptionId: payload.selectedOptionId,
            followups: payload.followups,
            wakeRequester: payload.wakeRequester,
            targetAssignment,
            activeLeaseGen: activeLease,
            auditSeq: revision,
            at,
          })

          for (const followup of prepared.followups) {
            if (followup.owner._tag === 'Mate') {
              const ownerMate = yield* ws.store.getMate(followup.owner.mateId)
              if (Option.isNone(ownerMate) || ownerMate.value.status === 'ended') {
                return yield* Fault.make({
                  code: 'INVALID_STATE',
                  message: `Followup ${followup.followupId} owner mate ${followup.owner.mateId} is not active.`,
                })
              }
            }
            if (followup.trackId !== undefined) {
              const trackOpt = yield* ws.store.getTrack(followup.trackId)
              if (Option.isNone(trackOpt)) {
                return yield* Fault.make({
                  code: 'NOT_FOUND',
                  message: `Followup ${followup.followupId} track ${followup.trackId} not found.`,
                })
              }
              if (trackOpt.value.status === 'retired') {
                return yield* Fault.make({
                  code: 'INVALID_STATE',
                  message: `Followup ${followup.followupId} cannot attach to retired track ${followup.trackId}.`,
                })
              }
              if (followup.owner._tag === 'Mate' && trackOpt.value.mateId !== followup.owner.mateId) {
                return yield* Fault.make({
                  code: 'FORBIDDEN',
                  message: `Followup ${followup.followupId} track ${followup.trackId} belongs to ${trackOpt.value.mateId}, not ${followup.owner.mateId}.`,
                })
              }
            }
          }

          yield* ws.store.updateAsk(prepared.ask)
          for (const followup of prepared.followups)
            yield* ws.store.insertFollowup(followup)
          for (const decision of decisionsToRecord)
            yield* ws.store.insertDecision(decision)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: ask.trackId })

          const topics: Array<import('@/storage/internal').ReactivityTopic> = ['asks', 'followups', 'audit']
          if (decisionsToRecord.length > 0)
            topics.push('decisions')
          if (prepared.wake !== undefined)
            topics.push('wakes')
          yield* ws.store.invalidate(topics)
          return {
            ask: prepared.ask,
            followups: prepared.followups,
            decisions: [...decisionsToRecord],
            revision,
            ...(prepared.wake !== undefined
              ? { wake: prepared.wake }
              : {}),
          }
        }),
      })
    }),
  )
})

export const handleAskCancel = Effect.fn('daemon/collaboration/handleAskCancel')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly askId: AskId
  readonly caller: Option.Option<Caller>
  readonly payload: AskCancelPayload
}) {
  const { ws, askId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'ask.cancel')
      const askOpt = yield* ws.store.getAsk(askId)
      if (Option.isNone(askOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Ask ${askId} not found.` })
      const ask = askOpt.value
      yield* authorizeAskCancel(caller, ask, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'ask.cancel',
        fingerprint: {
          caller: Option.getOrNull(caller),
          askId,
          reason: payload.reason,
          supersededBy: payload.supersededBy ?? null,
        },
        responseSchema: AskCancelResponse,
        execute: Effect.gen(function* () {
          if (payload.supersededBy !== undefined) {
            const supOpt = yield* ws.store.getAsk(payload.supersededBy)
            if (Option.isNone(supOpt)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Superseding ask ${payload.supersededBy} not found.`,
              })
            }
          }
          const at = yield* ws.store.nowMillis
          const cancelled = yield* prepareAskCancel({
            ask,
            reason: payload.reason,
            supersededBy: payload.supersededBy,
            at,
          })
          yield* ws.store.updateAsk(cancelled)
          const revision = yield* ws.store.appendAudit({
            verb: 'ask.cancel',
            mateId: ask.asker._tag === 'Mate'
              ? ask.asker.mateId
              : undefined,
            trackId: ask.trackId,
            caller,
            payload: { askId, reason: payload.reason, supersededBy: payload.supersededBy ?? null },
          })
          yield* ws.store.invalidate(['asks', 'audit'])
          return { ask: cancelled, revision }
        }),
      })
    }),
  )
})

export const handleAskReopen = Effect.fn('daemon/collaboration/handleAskReopen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly askId: AskId
  readonly caller: Option.Option<Caller>
  readonly payload: AskReopenPayload
}) {
  const { ws, askId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const resolvedCaller = yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'ask.reopen')
      const askOpt = yield* ws.store.getAsk(askId)
      if (Option.isNone(askOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Ask ${askId} not found.` })
      const ask = askOpt.value
      if (resolvedCaller._tag === 'Mate' && (ask.asker._tag !== 'Mate' || ask.asker.mateId !== resolvedCaller.mateId)) {
        return yield* Fault.make({
          code: 'FORBIDDEN',
          message: `Mate ${resolvedCaller.mateId} can only reopen its own asks.`,
        })
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'ask.reopen',
        fingerprint: {
          caller: resolvedCaller,
          askId,
          reason: payload.reason,
        },
        responseSchema: AskReopenResponse,
        execute: Effect.gen(function* () {
          if (ask.trackId !== undefined) {
            const trackOpt = yield* ws.store.getTrack(ask.trackId)
            if (Option.isNone(trackOpt) || trackOpt.value.status === 'retired') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Cannot reopen ask ${askId}: track ${ask.trackId} is retired or missing.`,
              })
            }
          }
          if (ask.asker._tag === 'Mate') {
            const mateOpt = yield* ws.store.getMate(ask.asker.mateId)
            if (Option.isNone(mateOpt) || mateOpt.value.status === 'ended') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Cannot reopen ask ${askId}: mate ${ask.asker.mateId} is ended or missing.`,
              })
            }
          }
          const at = yield* ws.store.nowMillis
          const reopened = yield* prepareAskReopen({ ask, at })
          yield* ws.store.updateAsk(reopened)
          const revision = yield* ws.store.appendAudit({
            verb: 'ask.reopen',
            mateId: reopened.asker._tag === 'Mate'
              ? reopened.asker.mateId
              : undefined,
            trackId: reopened.trackId,
            caller,
            payload: { askId, reason: payload.reason, nextVersion: reopened.version },
          })
          yield* ws.store.invalidate(['asks', 'audit'])
          return { ask: reopened, revision }
        }),
      })
    }),
  )
})

export const handleFollowupUpdate = Effect.fn('daemon/collaboration/handleFollowupUpdate')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly followupId: FollowupId
  readonly caller: Option.Option<Caller>
  readonly payload: FollowupUpdatePayload
}) {
  const { ws, followupId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'followup.update')
      const followupOpt = yield* ws.store.getFollowup(followupId)
      if (Option.isNone(followupOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Followup ${followupId} not found.` })
      const followup = followupOpt.value
      yield* authorizeFollowupUpdate(caller, followup, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'followup.update',
        fingerprint: {
          caller: Option.getOrNull(caller),
          followupId,
          status: payload.status,
          disposition: payload.disposition ?? null,
          linkedCoordId: payload.linkedCoordId ?? null,
          linkedDeliverId: payload.linkedDeliverId ?? null,
        },
        responseSchema: FollowupUpdateResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const updated = yield* prepareFollowupUpdate({
            followup,
            status: payload.status,
            disposition: payload.disposition,
            linkedCoordId: payload.linkedCoordId,
            linkedDeliverId: payload.linkedDeliverId,
            at,
          })
          yield* ws.store.updateFollowup(updated)
          const revision = yield* ws.store.appendAudit({
            verb: 'followup.update',
            mateId: followup.owner._tag === 'Mate'
              ? followup.owner.mateId
              : undefined,
            trackId: followup.trackId,
            caller,
            payload: updated,
          })
          yield* ws.store.invalidate(['followups', 'audit'])
          return { followup: updated, revision }
        }),
      })
    }),
  )
})

export const handleCoordOpen = Effect.fn('daemon/collaboration/handleCoordOpen')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordOpenPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      const requesterMateId = yield* authorizeCoordOpen(caller, callerAssignment)
      const mateOpt = yield* ws.store.getMate(requesterMateId)
      if (Option.isNone(mateOpt) || mateOpt.value.status === 'ended') {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `Mate ${requesterMateId} is not active.`,
        })
      }

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.open',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId: payload.coordId,
          trackId: payload.trackId ?? null,
          summary: payload.summary,
          relatedAskId: payload.relatedAskId ?? null,
        },
        responseSchema: CoordOpenResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getCoord(payload.coordId)
          const track = payload.trackId !== undefined
            ? yield* ws.store.getTrack(payload.trackId)
            : Option.none()
          if (payload.relatedAskId !== undefined) {
            const relAsk = yield* ws.store.getAsk(payload.relatedAskId)
            if (Option.isNone(relAsk)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Related ask ${payload.relatedAskId} not found.`,
              })
            }
          }
          const activeLease = yield* ws.store.getActiveLease()
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.open',
            mateId: requesterMateId,
            trackId: payload.trackId,
            caller,
            payload: {
              coordId: payload.coordId,
              summary: payload.summary,
              relatedAskId: payload.relatedAskId ?? null,
            },
          })
          const prepared = yield* prepareCoordOpen({
            workspaceId,
            coordId: payload.coordId,
            requesterMateId,
            track,
            trackId: payload.trackId,
            summary: payload.summary,
            relatedAskId: payload.relatedAskId,
            existing,
            activeLeaseGen: activeLease,
            auditSeq: revision,
            at,
          })
          yield* ws.store.insertCoord(prepared.coord)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: payload.trackId })
          yield* ws.store.invalidate(
            prepared.wake !== undefined
              ? ['coords', 'wakes', 'audit']
              : ['coords', 'audit'],
          )
          return {
            coord: prepared.coord,
            revision,
            ...(prepared.wake !== undefined
              ? { wake: prepared.wake }
              : {}),
          }
        }),
      })
    }),
  )
})

export const handleCoordRespond = Effect.fn('daemon/collaboration/handleCoordRespond')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly coordId: CoordId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordRespondPayload
}) {
  const { ws, workspaceId, coordId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.respond',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId,
          response: payload.response,
        },
        responseSchema: CoordRespondResponse,
        execute: Effect.gen(function* () {
          const coordOpt = yield* ws.store.getCoord(coordId)
          if (Option.isNone(coordOpt)) {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Coordination ${coordId} not found.`,
            })
          }
          const coord = coordOpt.value
          const requesterAssignment = yield* ws.store.getAssignment(coord.requesterMateId)
          const at = yield* ws.store.nowMillis
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.respond',
            mateId: coord.requesterMateId,
            trackId: coord.trackId,
            caller,
            payload: { coordId, response: payload.response },
          })
          const prepared = yield* prepareCoordRespond({
            workspaceId,
            coord,
            response: payload.response,
            requesterAssignment,
            auditSeq: revision,
            at,
          })
          yield* ws.store.updateCoord(prepared.coord)
          yield* ws.store.deleteQueuedWakesByCauseCoord(coordId)
          if (prepared.wake !== undefined)
            yield* ws.store.insertWake(prepared.wake, { trackId: coord.trackId })
          yield* ws.store.invalidate(['coords', 'wakes', 'audit'])
          return {
            coord: prepared.coord,
            revision,
            ...(prepared.wake !== undefined
              ? { wake: prepared.wake }
              : {}),
          }
        }),
      })
    }),
  )
})

export const handleCoordCancel = Effect.fn('daemon/collaboration/handleCoordCancel')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly coordId: CoordId
  readonly caller: Option.Option<Caller>
  readonly payload: CoordCancelPayload
}) {
  const { ws, coordId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      const callerAssignment = Option.isSome(caller) && caller.value._tag === 'Mate'
        ? yield* ws.store.getAssignment(caller.value.mateId)
        : Option.none()
      yield* authorizeNonNoticeCaller(caller, callerAssignment, activeLease, 'coord.cancel')
      const coordOpt = yield* ws.store.getCoord(coordId)
      if (Option.isNone(coordOpt))
        return yield* Fault.make({ code: 'NOT_FOUND', message: `Coordination ${coordId} not found.` })
      const coord = coordOpt.value
      yield* authorizeCoordCancel(caller, coord, callerAssignment, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'coord.cancel',
        fingerprint: {
          caller: Option.getOrNull(caller),
          coordId,
          reason: payload.reason,
        },
        responseSchema: CoordCancelResponse,
        execute: Effect.gen(function* () {
          const at = yield* ws.store.nowMillis
          const cancelled = yield* prepareCoordCancel({
            coord,
            reason: payload.reason,
            at,
          })
          yield* ws.store.updateCoord(cancelled)
          yield* ws.store.deleteQueuedWakesByCauseCoord(coordId)
          const revision = yield* ws.store.appendAudit({
            verb: 'coord.cancel',
            mateId: coord.requesterMateId,
            trackId: coord.trackId,
            caller,
            payload: { coordId, reason: payload.reason },
          })
          yield* ws.store.invalidate(['coords', 'wakes', 'audit'])
          return { coord: cancelled, revision }
        }),
      })
    }),
  )
})

export const handleWakeSend = Effect.fn('daemon/collaboration/handleWakeSend')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly workspaceId: WorkspaceId
  readonly caller: Option.Option<Caller>
  readonly payload: WakeSendPayload
}) {
  const { ws, workspaceId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeWakeSend(caller, payload.target, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'wake.send',
        fingerprint: {
          caller: Option.getOrNull(caller),
          target: payload.target,
          agentStatement: payload.agentStatement ?? null,
          userQuote: payload.userQuote ?? null,
          quoteOrigin: payload.quoteOrigin ?? null,
          urgent: payload.urgent ?? false,
        },
        responseSchema: WakeSendResponse,
        execute: Effect.gen(function* () {
          let wakeTarget: WakeTarget
          let targetTrackId = Option.none<import('@/wire').TrackId>()

          if (payload.target._tag === 'Firstmate') {
            if (Option.isNone(activeLease)) {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: 'No active Firstmate lease to wake.',
              })
            }
            wakeTarget = { _tag: 'Firstmate', leaseGen: activeLease.value }
          }
          else {
            const mateOpt = yield* ws.store.getMate(payload.target.mateId)
            if (Option.isNone(mateOpt)) {
              return yield* Fault.make({
                code: 'NOT_FOUND',
                message: `Mate ${payload.target.mateId} not found.`,
              })
            }
            if (mateOpt.value.status === 'ended') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${payload.target.mateId} has ended.`,
              })
            }
            const assignOpt = yield* ws.store.getAssignment(payload.target.mateId)
            if (Option.isNone(assignOpt) || assignOpt.value.state._tag === 'Unbound') {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: `Mate ${payload.target.mateId} has no active assignment to wake.`,
              })
            }
            const activeTrack = yield* ws.store.getActiveTrackByMate(payload.target.mateId)
            targetTrackId = Option.map(activeTrack, t => t.trackId)
            wakeTarget = {
              _tag: 'Mate',
              mateId: payload.target.mateId,
              generation: assignOpt.value.generation,
            }
          }

          const revision = yield* ws.store.appendAudit({
            verb: 'wake.send',
            mateId: payload.target._tag === 'Mate'
              ? payload.target.mateId
              : undefined,
            trackId: Option.getOrUndefined(targetTrackId),
            caller,
            payload: {
              target: wakeTarget,
              urgent: payload.urgent ?? false,
              hasUserQuote: payload.userQuote !== undefined,
              hasAgentStatement: payload.agentStatement !== undefined,
            },
          })

          const wake = yield* prepareVerticalWake({
            workspaceId,
            opId: payload.opId,
            target: wakeTarget,
            trackId: Option.getOrUndefined(targetTrackId),
            agentStatement: payload.agentStatement,
            userQuote: payload.userQuote,
            quoteOrigin: payload.quoteOrigin,
            urgent: payload.urgent ?? false,
            auditSeq: revision,
          })

          yield* ws.store.insertWake(wake, {
            trackId: Option.getOrUndefined(targetTrackId),
          })
          yield* ws.store.invalidate(['wakes', 'audit'])
          return { wake, revision }
        }),
      })
    }),
  )
})

export const handleNoticeAck = Effect.fn('daemon/collaboration/handleNoticeAck')(function* (input: {
  readonly ws: WorkspaceRuntime
  readonly noticeId: Id
  readonly caller: Option.Option<Caller>
  readonly payload: NoticeAckPayload
}) {
  const { ws, noticeId, caller, payload } = input
  return yield* ws.store.withWriteTx(
    Effect.gen(function* () {
      const activeLease = yield* ws.store.getActiveLease()
      yield* authorizeControlWrite(caller, activeLease)

      return yield* ws.store.runIdempotent({
        opId: payload.opId,
        verb: 'notice.ack',
        fingerprint: {
          caller: Option.getOrNull(caller),
          noticeId,
        },
        responseSchema: NoticeAckResponse,
        execute: Effect.gen(function* () {
          const existing = yield* ws.store.getNoticeRow(noticeId)
          if (Option.isNone(existing)) {
            return yield* Fault.make({
              code: 'NOT_FOUND',
              message: `Notice ${noticeId} not found.`,
            })
          }
          const acked = yield* ws.store.ackNotice(noticeId)
          if (!acked) {
            const revision = yield* ws.store.getRevision()
            return { noticeId, acked: false, revision }
          }
          const revision = yield* ws.store.appendAudit({
            verb: 'notice.ack',
            trackId: existing.value.track_id ?? undefined,
            caller,
            payload: { noticeId },
          })
          yield* ws.store.invalidate(['notices', 'audit'])
          return { noticeId, acked: true, revision }
        }),
      })
    }),
  )
})
