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
  AssignmentDispatchPayload,
  AssignmentDispatchResponse,
  AssignmentHandoverPayload,
  AssignmentHandoverResponse,
  DaemonStatus,
  EventsQueryRole,
  Fault,
  GenerationFromString,
  MateCreatePayload,
  MateCreateResponse,
  MateId,
  MateShowResponse,
  MateUpdatePayload,
  MateUpdateResponse,
  NoticeEmitPayload,
  NoticeEmitResponse,
  STRICT_PARSE_OPTIONS,
  Text,
  TrackId,
  TrackOpenPayload,
  TrackOpenResponse,
  TrackSummaryPayload,
  TrackSummaryResponse,
  WakeDonePayload,
  WakeDoneResponse,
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
    HttpApiEndpoint.post('assignmentDispatch', '/v1/workspaces/:workspaceId/mates/:mateId/dispatch', {
      params: {
        workspaceId: WorkspaceId,
        mateId: MateId,
      },
      payload: AssignmentDispatchPayload,
      success: AssignmentDispatchResponse,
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
    HttpApiEndpoint.post('wakeDone', '/v1/workspaces/:workspaceId/wakes/done', {
      params: {
        workspaceId: WorkspaceId,
      },
      payload: WakeDonePayload,
      success: WakeDoneResponse,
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
