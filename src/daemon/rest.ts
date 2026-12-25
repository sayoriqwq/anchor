import type { AppProvisionPort, ManagedLifecyclePort } from '@/wake/ports'
import { pid } from 'node:process'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { Headers, HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import {
  AnchorDaemonApi,
  CALLER_HEADER,
  CallerAuth,
  CurrentCaller,
  decodeCallerHeader,
  Fault,
  Nat,
} from '@/wire'
import {
  handleAssignmentAttach,
  handleAssignmentBindSession,
  handleAssignmentDispatch,
  handleAssignmentHandover,
} from './assignments'
import {
  handleAskCancel,
  handleAskOpen,
  handleAskReopen,
  handleAskReply,
  handleFollowupUpdate,
  handleLeaseAcquire,
  handleLeaseRelease,
} from './collaboration'
import {
  handleCoordCancel,
  handleCoordOpen,
  handleCoordRespond,
  handleNoticeAck,
  handleWakeSend,
} from './coordination'
import {
  handleAuditList,
  handleDecisionExport,
  handleDecisionList,
  handleDecisionRecord,
} from './decisions'
import {
  handleDeliverCancel,
  handleDeliverEscalate,
  handleDeliverEvidence,
  handleDeliverReopen,
  handleDeliverSettle,
  handleDeliverSubmit,
} from './delivers'
import {
  handleMateCreate,
  handleMateShow,
  handleMateUpdate,
  handleNoticeEmit,
  handleOverview,
  handlePresenceReport,
  handleTrackOpen,
  handleTrackSummary,
  handleView,
  handleWakeDone,
} from './governance'
import { PresetResolverService } from './presets'
import {
  handleAssignmentUnbind,
  handleMateEnd,
  handleRuntimeReset,
  handleTrackRetire,
  handleTrackRetireCheck,
} from './retire'
import { WorkspaceRegistry } from './workspaces'

export class DaemonRuntimeInfo extends Context.Service<
  DaemonRuntimeInfo,
  { readonly socketPath: string }
>()('anchor/daemon/rest/DaemonRuntimeInfo') {}

export class ManagedLifecycleService extends Context.Service<
  ManagedLifecycleService,
  Option.Option<ManagedLifecyclePort>
>()('anchor/daemon/rest/ManagedLifecycleService') {}

export class AppProvisionService extends Context.Service<
  AppProvisionService,
  Option.Option<AppProvisionPort>
>()('anchor/daemon/rest/AppProvisionService') {}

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
    const appProvisionOpt = yield* AppProvisionService
    const presetResolver = yield* PresetResolverService
    const reactivity = yield* Reactivity.Reactivity

    const buildDaemonStatus = Effect.gen(function* () {
      const currentPid = yield* decodeNat(pid).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
      )
      return {
        version: 'v1' as const,
        ok: true as const,
        pid: currentPid,
        socketPath: runtimeInfo.socketPath,
      }
    })

    return handlers.handleAll({
      status: () => buildDaemonStatus,

      overview: () =>
        Effect.gen(function* () {
          const daemon = yield* buildDaemonStatus
          const registered = yield* registry.listWorkspaces
          return yield* handleOverview({
            daemon,
            registered,
            borrowWorkspace: registry.borrowWorkspace,
          })
        }),

      workspaceOpen: ({ payload }) => registry.openWorkspace(payload.rootPath),

      view: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleView({ ws, workspaceId: params.workspaceId })
          }),
        ),

      mateCreate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleMateCreate({ ws, caller, payload })
          }),
        ),

      mateShow: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleMateShow({ ws, workspaceId: params.workspaceId, mateId: params.mateId })
          }),
        ),

      mateUpdate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleMateUpdate({
              ws,
              mateId: params.mateId,
              caller,
              payload,
            })
          }),
        ),

      mateEnd: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleMateEnd({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
            })
          }),
        ),

      trackOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackOpen({ ws, caller, payload })
          }),
        ),

      trackSummary: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackSummary({
              ws,
              trackId: params.trackId,
              caller,
              payload,
            })
          }),
        ),

      trackRetireCheck: ({ params }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackRetireCheck({ ws, trackId: params.trackId })
          }),
        ),

      trackRetire: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleTrackRetire({
              ws,
              trackId: params.trackId,
              caller,
              payload,
            })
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
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
              appProvisionOpt,
              presetResolver,
            })
          }),
        ),

      assignmentAttach: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentAttach({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
              caller,
              payload,
              presetResolver,
            })
          }),
        ),

      assignmentBindSession: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentBindSession({
              ws,
              mateId: params.mateId,
              caller,
              payload,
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
              mateId: params.mateId,
              caller,
              payload,
              lifecycleOpt,
              appProvisionOpt,
              presetResolver,
            })
          }),
        ),

      assignmentUnbind: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAssignmentUnbind({
              ws,
              workspaceId: params.workspaceId,
              mateId: params.mateId,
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
            return yield* handleWakeDone({ ws, caller, payload })
          }),
        ),

      wakeSend: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleWakeSend({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      leaseAcquire: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleLeaseAcquire({ ws, caller, payload })
          }),
        ),

      leaseRelease: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleLeaseRelease({ ws, caller, payload })
          }),
        ),

      askOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskOpen({ ws, caller, payload })
          }),
        ),

      askReply: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskReply({
              ws,
              workspaceId: params.workspaceId,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      askCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskCancel({
              ws,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      askReopen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAskReopen({
              ws,
              askId: params.askId,
              caller,
              payload,
            })
          }),
        ),

      followupUpdate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleFollowupUpdate({
              ws,
              followupId: params.followupId,
              caller,
              payload,
            })
          }),
        ),

      coordOpen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordOpen({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      coordRespond: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordRespond({
              ws,
              workspaceId: params.workspaceId,
              coordId: params.coordId,
              caller,
              payload,
            })
          }),
        ),

      coordCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleCoordCancel({
              ws,
              coordId: params.coordId,
              caller,
              payload,
            })
          }),
        ),

      decisionRecord: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionRecord({ ws, caller, payload })
          }),
        ),

      decisionList: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionList({
              ws,
              workspaceId: params.workspaceId,
              trackId: query.trackId,
              mateId: query.mateId,
              includeSuperseded: query.includeSuperseded === 'true',
              heavyOnly: query.heavyOnly === 'true',
            })
          }),
        ),

      decisionExport: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDecisionExport({
              ws,
              workspaceId: params.workspaceId,
              trackId: query.trackId,
            })
          }),
        ),

      deliverSubmit: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverSubmit({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      deliverEvidence: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverEvidence({
              ws,
              workspaceId: params.workspaceId,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverEscalate: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverEscalate({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverSettle: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverSettle({
              ws,
              workspaceId: params.workspaceId,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverCancel: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverCancel({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      deliverReopen: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleDeliverReopen({
              ws,
              deliverId: params.deliverId,
              caller,
              payload,
            })
          }),
        ),

      runtimeReset: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleRuntimeReset({ ws, caller, payload })
          }),
        ),

      auditList: ({ params, query }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleAuditList({
              ws,
              workspaceId: params.workspaceId,
              afterSeq: query.afterSeq,
              limit: query.limit,
              mateId: query.mateId,
              trackId: query.trackId,
              order: query.order,
            })
          }),
        ),

      noticeEmit: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleNoticeEmit({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
            })
          }),
        ),

      noticeAck: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handleNoticeAck({
              ws,
              noticeId: params.noticeId,
              caller,
              payload,
            })
          }),
        ),

      presenceReport: ({ params, payload }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const caller = yield* CurrentCaller
            const ws = yield* registry.borrowWorkspace(params.workspaceId)
            return yield* handlePresenceReport({
              ws,
              workspaceId: params.workspaceId,
              caller,
              payload,
              reactivity,
            })
          }),
        ),
    })
  }),
)
