import type { Option } from 'effect'
import type { Caller } from './schema'
import { Context, Schema } from 'effect'
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  OpenApi,
} from 'effect/http-api'
import {
  AnchorSseEvent,
  AskCancelPayload,
  AskCancelResponse,
  AskId,
  AskOpenPayload,
  AskOpenResponse,
  AskReopenPayload,
  AskReopenResponse,
  AskReplyPayload,
  AskReplyResponse,
  AssignmentAttachPayload,
  AssignmentAttachResponse,
  AssignmentBindSessionPayload,
  AssignmentBindSessionResponse,
  AssignmentDispatchPayload,
  AssignmentDispatchResponse,
  AssignmentHandoverPayload,
  AssignmentHandoverResponse,
  AssignmentUnbindPayload,
  AssignmentUnbindResponse,
  AuditListResponse,
  AuditOrder,
  BooleanFlagFromString,
  CoordCancelPayload,
  CoordCancelResponse,
  CoordId,
  CoordOpenPayload,
  CoordOpenResponse,
  CoordRespondPayload,
  CoordRespondResponse,
  DaemonStatus,
  DecisionExportResponse,
  DecisionListResponse,
  DecisionRecordPayload,
  DecisionRecordResponse,
  DeliverCancelPayload,
  DeliverCancelResponse,
  DeliverEscalatePayload,
  DeliverEscalateResponse,
  DeliverEvidencePayload,
  DeliverEvidenceResponse,
  DeliverId,
  DeliverReopenPayload,
  DeliverReopenResponse,
  DeliverSettlePayload,
  DeliverSettleResponse,
  DeliverSubmitPayload,
  DeliverSubmitResponse,
  EventsQueryRole,
  Fault,
  FollowupId,
  FollowupUpdatePayload,
  FollowupUpdateResponse,
  GenerationFromString,
  GlobalEventsQueryRole,
  GlobalSseEvent,
  Id,
  LeaseAcquirePayload,
  LeaseAcquireResponse,
  LeaseReleasePayload,
  LeaseReleaseResponse,
  MateCreatePayload,
  MateCreateResponse,
  MateEndPayload,
  MateEndResponse,
  MateId,
  MateShowResponse,
  MateUpdatePayload,
  MateUpdateResponse,
  NatFromString,
  NoticeAckPayload,
  NoticeAckResponse,
  NoticeEmitPayload,
  NoticeEmitResponse,
  OverviewResponse,
  PresenceReportPayload,
  PresenceReportResponse,
  RuntimeResetPayload,
  RuntimeResetResponse,
  STRICT_PARSE_OPTIONS,
  Text,
  TrackId,
  TrackOpenPayload,
  TrackOpenResponse,
  TrackRetireCheckResponse,
  TrackRetirePayload,
  TrackRetireResponse,
  TrackSummaryPayload,
  TrackSummaryResponse,
  WakeDonePayload,
  WakeDoneResponse,
  WakeSendPayload,
  WakeSendResponse,
  WorkspaceId,
  WorkspaceOpenPayload,
  WorkspaceOpenResponse,
  WorkspaceView,
} from './schema'

export const CALLER_HEADER = 'x-anchor-caller' as const

export class CurrentCaller extends Context.Service<CurrentCaller, Option.Option<Caller>>()(
  'anchor/wire/api/CurrentCaller',
) {}

export class CallerAuth extends HttpApiMiddleware.Service<
  CallerAuth,
  {
    readonly provides: CurrentCaller
    readonly requires: never
  }
>()('anchor/wire/api/CallerAuth', {
  error: Fault,
}) {}

class AnchorRestApiGroup extends HttpApiGroup.make('rest')
  .add(
    HttpApiEndpoint.get('status', '/v1/status', {
      success: DaemonStatus,
      error: Fault,
    }),
    HttpApiEndpoint.get('overview', '/v1/overview', {
      success: OverviewResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('workspaceOpen', '/v1/workspaces/open', {
      payload: WorkspaceOpenPayload,
      success: WorkspaceOpenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('view', '/v1/workspaces/:workspaceId/view', {
      params: {
        workspaceId: WorkspaceId,
      },
      success: WorkspaceView,
      error: Fault,
    }),
    HttpApiEndpoint.post('mateCreate', '/v1/workspaces/:workspaceId/mates', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: MateCreatePayload,
      success: MateCreateResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('mateShow', '/v1/workspaces/:workspaceId/mates/:mateId', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      success: MateShowResponse,
      error: Fault,
    }),
    HttpApiEndpoint.patch('mateUpdate', '/v1/workspaces/:workspaceId/mates/:mateId', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: MateUpdatePayload,
      success: MateUpdateResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('mateEnd', '/v1/workspaces/:workspaceId/mates/:mateId/end', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: MateEndPayload,
      success: MateEndResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('trackOpen', '/v1/workspaces/:workspaceId/tracks', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: TrackOpenPayload,
      success: TrackOpenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('trackSummary', '/v1/workspaces/:workspaceId/tracks/:trackId/summary', {
      params: {
        workspaceId: WorkspaceId,
        trackId: TrackId,
      },
      payload: TrackSummaryPayload,
      success: TrackSummaryResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('trackRetireCheck', '/v1/workspaces/:workspaceId/tracks/:trackId/retire-check', {
      params: {
        workspaceId: WorkspaceId,
        trackId: TrackId,
      },
      success: TrackRetireCheckResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('trackRetire', '/v1/workspaces/:workspaceId/tracks/:trackId/retire', {
      params: {
        workspaceId: WorkspaceId,
        trackId: TrackId,
      },
      payload: TrackRetirePayload,
      success: TrackRetireResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('assignmentDispatch', '/v1/workspaces/:workspaceId/mates/:mateId/dispatch', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentDispatchPayload,
      success: AssignmentDispatchResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('assignmentAttach', '/v1/workspaces/:workspaceId/mates/:mateId/attach', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentAttachPayload,
      success: AssignmentAttachResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('assignmentBindSession', '/v1/workspaces/:workspaceId/mates/:mateId/session', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentBindSessionPayload,
      success: AssignmentBindSessionResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('assignmentHandover', '/v1/workspaces/:workspaceId/mates/:mateId/handover', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentHandoverPayload,
      success: AssignmentHandoverResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('assignmentUnbind', '/v1/workspaces/:workspaceId/mates/:mateId/unbind', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentUnbindPayload,
      success: AssignmentUnbindResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('wakeDone', '/v1/workspaces/:workspaceId/wakes/done', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: WakeDonePayload,
      success: WakeDoneResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('wakeSend', '/v1/workspaces/:workspaceId/wakes', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: WakeSendPayload,
      success: WakeSendResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('leaseAcquire', '/v1/workspaces/:workspaceId/lease', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: LeaseAcquirePayload,
      success: LeaseAcquireResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('leaseRelease', '/v1/workspaces/:workspaceId/lease/release', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: LeaseReleasePayload,
      success: LeaseReleaseResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('askOpen', '/v1/workspaces/:workspaceId/asks', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: AskOpenPayload,
      success: AskOpenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('askReply', '/v1/workspaces/:workspaceId/asks/:askId/reply', {
      params: {
        workspaceId: WorkspaceId,
        askId: AskId,
      },
      payload: AskReplyPayload,
      success: AskReplyResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('askCancel', '/v1/workspaces/:workspaceId/asks/:askId/cancel', {
      params: {
        workspaceId: WorkspaceId,
        askId: AskId,
      },
      payload: AskCancelPayload,
      success: AskCancelResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('askReopen', '/v1/workspaces/:workspaceId/asks/:askId/reopen', {
      params: {
        workspaceId: WorkspaceId,
        askId: AskId,
      },
      payload: AskReopenPayload,
      success: AskReopenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.patch('followupUpdate', '/v1/workspaces/:workspaceId/followups/:followupId', {
      params: {
        workspaceId: WorkspaceId,
        followupId: FollowupId,
      },
      payload: FollowupUpdatePayload,
      success: FollowupUpdateResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('coordOpen', '/v1/workspaces/:workspaceId/coords', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: CoordOpenPayload,
      success: CoordOpenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('coordRespond', '/v1/workspaces/:workspaceId/coords/:coordId/respond', {
      params: {
        workspaceId: WorkspaceId,
        coordId: CoordId,
      },
      payload: CoordRespondPayload,
      success: CoordRespondResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('coordCancel', '/v1/workspaces/:workspaceId/coords/:coordId/cancel', {
      params: {
        workspaceId: WorkspaceId,
        coordId: CoordId,
      },
      payload: CoordCancelPayload,
      success: CoordCancelResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('decisionRecord', '/v1/workspaces/:workspaceId/decisions', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: DecisionRecordPayload,
      success: DecisionRecordResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('decisionList', '/v1/workspaces/:workspaceId/decisions', {
      params: {
        workspaceId: WorkspaceId,
      },
      query: {
        trackId: Schema.optional(TrackId),
        mateId: Schema.optional(MateId),
        includeSuperseded: Schema.optional(BooleanFlagFromString),
        heavyOnly: Schema.optional(BooleanFlagFromString),
      },
      success: DecisionListResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('decisionExport', '/v1/workspaces/:workspaceId/decisions/export', {
      params: {
        workspaceId: WorkspaceId,
      },
      query: {
        trackId: Schema.optional(TrackId),
      },
      success: DecisionExportResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverSubmit', '/v1/workspaces/:workspaceId/delivers', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: DeliverSubmitPayload,
      success: DeliverSubmitResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverEvidence', '/v1/workspaces/:workspaceId/delivers/:deliverId/evidence', {
      params: {
        workspaceId: WorkspaceId,
        deliverId: DeliverId,
      },
      payload: DeliverEvidencePayload,
      success: DeliverEvidenceResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverEscalate', '/v1/workspaces/:workspaceId/delivers/:deliverId/escalate', {
      params: {
        workspaceId: WorkspaceId,
        deliverId: DeliverId,
      },
      payload: DeliverEscalatePayload,
      success: DeliverEscalateResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverSettle', '/v1/workspaces/:workspaceId/delivers/:deliverId/settle', {
      params: {
        workspaceId: WorkspaceId,
        deliverId: DeliverId,
      },
      payload: DeliverSettlePayload,
      success: DeliverSettleResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverCancel', '/v1/workspaces/:workspaceId/delivers/:deliverId/cancel', {
      params: {
        workspaceId: WorkspaceId,
        deliverId: DeliverId,
      },
      payload: DeliverCancelPayload,
      success: DeliverCancelResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('deliverReopen', '/v1/workspaces/:workspaceId/delivers/:deliverId/reopen', {
      params: {
        workspaceId: WorkspaceId,
        deliverId: DeliverId,
      },
      payload: DeliverReopenPayload,
      success: DeliverReopenResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('runtimeReset', '/v1/workspaces/:workspaceId/runtime/reset', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: RuntimeResetPayload,
      success: RuntimeResetResponse,
      error: Fault,
    }),
    HttpApiEndpoint.get('auditList', '/v1/workspaces/:workspaceId/audit', {
      params: {
        workspaceId: WorkspaceId,
      },
      query: {
        afterSeq: Schema.optional(NatFromString),
        limit: Schema.optional(NatFromString),
        mateId: Schema.optional(MateId),
        trackId: Schema.optional(TrackId),
        order: Schema.optional(AuditOrder),
      },
      success: AuditListResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('noticeEmit', '/v1/workspaces/:workspaceId/notices', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: NoticeEmitPayload,
      success: NoticeEmitResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('noticeAck', '/v1/workspaces/:workspaceId/notices/:noticeId/ack', {
      params: {
        workspaceId: WorkspaceId,
        noticeId: Id,
      },
      payload: NoticeAckPayload,
      success: NoticeAckResponse,
      error: Fault,
    }),
    HttpApiEndpoint.post('presenceReport', '/v1/workspaces/:workspaceId/presence', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: PresenceReportPayload,
      success: PresenceReportResponse,
      error: Fault,
    }),
  )
  .middleware(CallerAuth)
  .annotateMerge(
    OpenApi.annotations({
      title: 'Anchor REST API',
      description: 'Pure JSON endpoints compatible with Swift OpenAPI code generation.',
    }),
  ) {}

class AnchorEventsApiGroup extends HttpApiGroup.make('events')
  .add(
    HttpApiEndpoint.get('subscribeGlobal', '/v1/events', {
      query: {
        role: Schema.optional(GlobalEventsQueryRole),
      },
      success: HttpApiSchema.StreamSse({
        data: GlobalSseEvent,
        error: Fault,
        keepAlive: '15 seconds',
      }),
      error: Fault,
    }),
    HttpApiEndpoint.get('subscribe', '/v1/workspaces/:workspaceId/events', {
      params: {
        workspaceId: WorkspaceId,
      },
      query: {
        role: Schema.optional(EventsQueryRole),
        mateId: Schema.optional(MateId),
        generation: Schema.optional(GenerationFromString),
        sessionFile: Schema.optional(Text),
      },
      success: HttpApiSchema.StreamSse({
        data: AnchorSseEvent,
        error: Fault,
        keepAlive: '15 seconds',
      }),
      error: Fault,
    }),
  )
  .middleware(CallerAuth) {}

export class AnchorRestApi extends HttpApi.make('anchor-rest')
  .add(AnchorRestApiGroup)
  .annotate(HttpApi.ParseOptions, STRICT_PARSE_OPTIONS)
  .annotate(HttpApi.HeadersParseOptions, {})
  .annotateMerge(
    OpenApi.annotations({
      title: 'Anchor REST API',
      version: '1.0.0',
    }),
  ) {}

export class AnchorDaemonApi extends HttpApi.make('anchor-daemon')
  .addHttpApi(AnchorRestApi)
  .add(AnchorEventsApiGroup)
  .annotate(HttpApi.ParseOptions, STRICT_PARSE_OPTIONS)
  .annotate(HttpApi.HeadersParseOptions, {}) {}
