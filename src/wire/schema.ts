import { Schema } from 'effect'

const opt = Schema.optionalKey
const encoder = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength
}

export const MAX_TEXT_UTF8_BYTES = 32_768

export const STRICT_PARSE_OPTIONS = {
  onExcessProperty: 'error',
} as const

export function Utf8Text(maxBytes: number) {
  return Schema.String.check(
    Schema.isPattern(/\S/),
    Schema.makeFilter(s => utf8ByteLength(s) <= maxBytes, {
      title: `Utf8MaxBytes(${maxBytes})`,
    }),
  )
}

export const Text = Utf8Text(MAX_TEXT_UTF8_BYTES)
export type Text = typeof Text.Type

export const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9][\w.:-]{0,127}$/i))
export type Id = typeof Id.Type

export const Nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export type Nat = typeof Nat.Type

export const WorkspaceId = Id.pipe(Schema.brand('WorkspaceId'))
export type WorkspaceId = typeof WorkspaceId.Type

export const TrackId = Id.pipe(Schema.brand('TrackId'))
export type TrackId = typeof TrackId.Type

export const DecisionId = Id.pipe(Schema.brand('DecisionId'))
export type DecisionId = typeof DecisionId.Type

export const PendingId = Id.pipe(Schema.brand('PendingId'))
export type PendingId = typeof PendingId.Type

export const WakeId = Id.pipe(Schema.brand('WakeId'))
export type WakeId = typeof WakeId.Type

const DriftId = Id.pipe(Schema.brand('DriftId'))

export const OpId = Id.pipe(Schema.brand('OpId'))
export type OpId = typeof OpId.Type

export const AuditSeq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('AuditSeq'))
export type AuditSeq = typeof AuditSeq.Type

export const Generation = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('Generation'))
export type Generation = typeof Generation.Type

export const GenerationFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(Generation))

const Target = Schema.Literals(['user', 'firstmate'])
const JudgedBy = Schema.Literals(['user', 'firstmate'])
const SettleVia = Schema.Literals(['board', 'firstmate', 'mate-chat'])

export const Station = Schema.Union([
  Schema.TaggedStruct('Firstmate', {}),
  Schema.TaggedStruct('Mate', { trackId: TrackId }),
])
export type Station = typeof Station.Type

export const Caller = Schema.Union([
  Schema.TaggedStruct('Board', {}),
  Schema.TaggedStruct('Firstmate', { leaseGen: Generation }),
  Schema.TaggedStruct('Mate', { trackId: TrackId, generation: Generation }),
  Schema.TaggedStruct('NoticeOnly', {}),
])
export type Caller = typeof Caller.Type

const FaultCode = Schema.Literals([
  'FORBIDDEN',
  'STALE_GENERATION',
  'NOT_FOUND',
  'CONFLICT',
  'INVALID_STATE',
  'IDEMPOTENCY_MISMATCH',
  'WORKSPACE_UNINITIALIZED',
  'UNAVAILABLE',
  'INTERNAL',
])

export class Fault extends Schema.TaggedError<Fault, { readonly brand: unique symbol }>()(
  'Fault',
  {
    code: FaultCode,
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}

export class RetryableDeliveryError extends Schema.TaggedError<
  RetryableDeliveryError,
  { readonly brand: unique symbol }
>()(
  'RetryableDeliveryError',
  {
    reason: Schema.String,
  },
) {}

export const TrackStatus = Schema.Literals(['active', 'paused', 'retired'])
export type TrackStatus = typeof TrackStatus.Type

export const Track = Schema.Struct({
  trackId: TrackId,
  title: Text,
  standing: Schema.Boolean,
  status: TrackStatus,
  summary: opt(Text),
})
export type Track = typeof Track.Type

export const DispatchInput = Schema.Struct({
  trackId: TrackId,
  instruction: Text,
  preset: opt(Id),
})
export type DispatchInput = typeof DispatchInput.Type

export const RetireTrackCmd = Schema.TaggedStruct('track.retire', {
  trackId: TrackId,
  expectedRevision: AuditSeq,
})
export type RetireTrackCmd = typeof RetireTrackCmd.Type

const CliHostBinding = Schema.Union([
  Schema.TaggedStruct('Pi', {
    sessionFile: Text,
    herdrTabId: opt(Text),
  }),
  Schema.TaggedStruct('AgyCli', {
    herdrTabId: Text,
    conversationId: opt(Text),
  }),
])

const AppHostBinding = Schema.Union([
  Schema.TaggedStruct('CodexApp', { threadId: Text, cwd: Text }),
  Schema.TaggedStruct('AntigravityApp', { conversationId: Text, workspace: Text }),
])

export const HostBinding = Schema.Union([CliHostBinding, AppHostBinding])
export type HostBinding = typeof HostBinding.Type

export const ManagedCliHandle = Schema.Struct({
  ownedByDaemon: Schema.Literal(true),
  binding: CliHostBinding,
})
export type ManagedCliHandle = typeof ManagedCliHandle.Type

export const AssignmentTarget = Schema.Union([
  Schema.TaggedStruct('Managed', {
    handle: ManagedCliHandle,
    preset: opt(Id),
  }),
  Schema.TaggedStruct('Companion', { binding: HostBinding }),
])
export type AssignmentTarget = typeof AssignmentTarget.Type

const AssignmentHandoverTarget = Schema.Union([
  Schema.TaggedStruct('Managed', {
    preset: opt(Id),
  }),
  Schema.TaggedStruct('Companion', { binding: HostBinding }),
])

export const AssignmentState = Schema.Union([
  Schema.TaggedStruct('Managed', {
    handle: ManagedCliHandle,
    preset: opt(Id),
  }),
  Schema.TaggedStruct('Companion', { binding: HostBinding }),
  Schema.TaggedStruct('Unbound', { reason: Text }),
])
export type AssignmentState = typeof AssignmentState.Type

export const Assignment = Schema.Struct({
  trackId: TrackId,
  generation: Generation,
  state: AssignmentState,
  updatedAt: Nat,
})
export type Assignment = typeof Assignment.Type

const DecisionInput = Schema.Struct({
  quote: Text,
  note: opt(Text),
  heavy: Schema.Boolean,
  supersedes: opt(DecisionId),
})

export const Decision = Schema.Struct({
  decisionId: DecisionId,
  trackId: TrackId,
  ...DecisionInput.fields,
  at: Nat,
})
export type Decision = typeof Decision.Type

export const RecordDecisionsCmd = Schema.TaggedStruct('decision.record', {
  trackId: TrackId,
  decisions: Schema.NonEmptyArray(DecisionInput),
  wakeMessage: opt(Text),
})
export type RecordDecisionsCmd = typeof RecordDecisionsCmd.Type

const ReworkDisposition = Schema.Struct({
  waivedBy: Schema.Literal('user'),
  via: SettleVia,
  reason: Text,
  at: Nat,
})

const AskOpenState = Schema.TaggedStruct('Open', {})
const AskCancelledState = Schema.TaggedStruct('Cancelled', {
  reason: Text,
  replacedBy: opt(PendingId),
})
const AskAnsweredState = Schema.TaggedStruct('Answered', { via: SettleVia, judgedBy: JudgedBy, reply: Text })
const AskState = Schema.Union([AskOpenState, AskCancelledState, AskAnsweredState])

const DeliverOpenState = Schema.TaggedStruct('Open', {})
const DeliverCancelledState = Schema.TaggedStruct('Cancelled', {
  reason: Text,
  replacedBy: opt(PendingId),
})
const DeliverAcceptedState = Schema.TaggedStruct('Accepted', {
  via: SettleVia,
  judgedBy: Schema.Literal('user'),
  reply: Text,
})
const DeliverRejectedState = Schema.TaggedStruct('Rejected', {
  via: SettleVia,
  judgedBy: JudgedBy,
  reason: Text,
  disposition: opt(ReworkDisposition),
})
const DeliverState = Schema.Union([
  DeliverOpenState,
  DeliverCancelledState,
  DeliverAcceptedState,
  DeliverRejectedState,
])

export const AskPending = Schema.TaggedStruct('Ask', {
  pendingId: PendingId,
  trackId: TrackId,
  to: Target,
  body: Text,
  choices: Schema.Array(Text).pipe(opt),
  state: AskState,
  at: Nat,
})
export type AskPending = typeof AskPending.Type

export const DeliverPending = Schema.TaggedStruct('Deliver', {
  pendingId: PendingId,
  trackId: TrackId,
  to: Target,
  body: Text,
  assumptions: Schema.Array(Text),
  reworkOf: opt(PendingId),
  state: DeliverState,
  at: Nat,
})
export type DeliverPending = typeof DeliverPending.Type

export const Pending = Schema.Union([AskPending, DeliverPending])
export type Pending = typeof Pending.Type

const SettleResolution = Schema.Union([
  Schema.TaggedStruct('Answer', { judgedBy: JudgedBy, reply: Text }),
  Schema.TaggedStruct('Accept', {
    judgedBy: Schema.Literal('user'),
    reply: Text,
  }),
  Schema.TaggedStruct('Reject', { judgedBy: JudgedBy, reason: Text }),
])

export const SettlePendingCmd = Schema.TaggedStruct('pending.settle', {
  trackId: TrackId,
  pendingId: PendingId,
  expectedRevision: AuditSeq,
  resolution: SettleResolution,
  decisions: Schema.Array(DecisionInput).pipe(opt),
})
export type SettlePendingCmd = typeof SettlePendingCmd.Type

export const CancelPendingCmd = Schema.TaggedStruct('pending.cancel', {
  trackId: TrackId,
  pendingId: PendingId,
  expectedRevision: AuditSeq,
  intent: Schema.Literals(['withdraw_open', 'waive_rework']),
  reason: Text,
})
export type CancelPendingCmd = typeof CancelPendingCmd.Type

export const OpenPending = Schema.Union([
  Schema.TaggedStruct('Ask', { ...AskPending.fields, state: AskOpenState }),
  Schema.TaggedStruct('Deliver', { ...DeliverPending.fields, state: DeliverOpenState }),
])
export type OpenPending = typeof OpenPending.Type

export const ActiveRejectedDeliver = Schema.TaggedStruct('Deliver', {
  ...DeliverPending.fields,
  state: Schema.TaggedStruct('Rejected', { via: SettleVia, judgedBy: JudgedBy, reason: Text }),
})
export type ActiveRejectedDeliver = typeof ActiveRejectedDeliver.Type

export const AnsweredAskRef = Schema.Struct({
  pendingId: PendingId,
  reply: Text,
  deliveryUncertain: Schema.Boolean,
})
export type AnsweredAskRef = typeof AnsweredAskRef.Type

export const DecisionContextItem = Schema.Union([
  Schema.TaggedStruct('Full', { decision: Decision }),
  Schema.TaggedStruct('Summary', { decisionId: DecisionId, summary: Text, readRef: Text }),
])
export type DecisionContextItem = typeof DecisionContextItem.Type

export const ContextPack = Schema.Struct({
  track: Track,
  callbackHint: Text,
  instruction: Text,
  heavyDecisions: Schema.Array(DecisionContextItem),
  truncated: Schema.Boolean,
  utf8BudgetBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(MAX_TEXT_UTF8_BYTES),
  ),
  openPendings: Schema.Array(OpenPending),
  pendingReworks: Schema.Array(ActiveRejectedDeliver),
  unhandedAnswers: Schema.Array(AnsweredAskRef),
})
export type ContextPack = typeof ContextPack.Type

export const WakeTarget = Schema.Union([
  Schema.TaggedStruct('Firstmate', { leaseGen: Generation }),
  Schema.TaggedStruct('Mate', { trackId: TrackId, generation: Generation }),
])
export type WakeTarget = typeof WakeTarget.Type

export const WakeCause = Schema.Union([
  Schema.TaggedStruct('Boot', { auditSeq: AuditSeq }),
  Schema.TaggedStruct('PendingOpened', { pendingId: PendingId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('PendingSettled', { pendingId: PendingId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('ExplicitWake', { opId: OpId, auditSeq: AuditSeq }),
])
export type WakeCause = typeof WakeCause.Type

export const WakeStatus = Schema.Union([
  Schema.TaggedStruct('Queued', {}),
  Schema.TaggedStruct('Sending', { claimedAt: Nat }),
  Schema.TaggedStruct('UnknownCheck', {
    reason: Text,
    queueId: opt(Text),
  }),
  Schema.TaggedStruct('NeedsRelay', { reason: Text }),
])
export type WakeStatus = typeof WakeStatus.Type

export const WakeJob = Schema.Struct({
  wakeId: WakeId,
  target: WakeTarget,
  cause: WakeCause,
  message: Text,
  urgent: Schema.Boolean,
  status: WakeStatus,
})
export type WakeJob = typeof WakeJob.Type

export const Notice = Schema.Struct({
  noticeId: Id,
  workspace: WorkspaceId,
  trackId: opt(TrackId),
  kind: Text,
  summary: Text,
  evidence: Text,
})
export type Notice = typeof Notice.Type

export const Drift = Schema.Struct({
  driftId: DriftId,
  trackId: TrackId,
  expected: Text,
  actual: Text,
  evidence: Text,
  epistemic: Schema.Literals(['Fact', 'Inference']),
  layer: opt(Schema.Literals([
    'L0',
    'L1',
    'L2',
    'L3',
    'local',
  ])),
  product: Schema.Literals([
    'North',
    'Anchor',
    'Flow',
    'Kit',
    'consumer',
  ]).pipe(opt),
  status: Schema.Literals([
    'open',
    'verified',
    'recurred',
    'retired',
  ]),
})
export type Drift = typeof Drift.Type

export const WorkspaceConfig = Schema.Struct({
  workspaceId: WorkspaceId,
})
export type WorkspaceConfig = typeof WorkspaceConfig.Type

export const WorkspaceOpenPayload = Schema.Struct({
  rootPath: Text,
})
export type WorkspaceOpenPayload = typeof WorkspaceOpenPayload.Type

export const WorkspaceOpenResponse = Schema.Struct({
  workspaceId: WorkspaceId,
  rootPath: Text,
})
export type WorkspaceOpenResponse = typeof WorkspaceOpenResponse.Type

export const DaemonStatus = Schema.Struct({
  version: Schema.Literal('v1'),
  ok: Schema.Literal(true),
  pid: Nat,
  socketPath: Schema.String,
})

export const TrackOpenPayload = Schema.Struct({
  opId: OpId,
  trackId: TrackId,
  title: Text,
  standing: Schema.Boolean,
  summary: opt(Text),
})
export type TrackOpenPayload = typeof TrackOpenPayload.Type

export const TrackOpenResponse = Schema.Struct({
  track: Track,
  revision: AuditSeq,
})
export type TrackOpenResponse = typeof TrackOpenResponse.Type

export const TrackSummaryPayload = Schema.Struct({
  opId: OpId,
  summary: Text,
})

export const TrackSummaryResponse = Schema.Struct({
  track: Track,
  revision: AuditSeq,
})
export type TrackSummaryResponse = typeof TrackSummaryResponse.Type

export const AssignmentDispatchPayload = Schema.Struct({
  opId: OpId,
  instruction: Text,
  preset: opt(Id),
})
export type AssignmentDispatchPayload = typeof AssignmentDispatchPayload.Type

export const AssignmentDispatchResponse = Schema.Struct({
  assignment: Assignment,
  contextPack: ContextPack,
  wake: WakeJob,
  revision: AuditSeq,
})
export type AssignmentDispatchResponse = typeof AssignmentDispatchResponse.Type

export const AssignmentHandoverPayload = Schema.Struct({
  opId: OpId,
  expectedGeneration: Generation,
  instruction: Text,
  target: AssignmentHandoverTarget,
})
export type AssignmentHandoverPayload = typeof AssignmentHandoverPayload.Type

export const AssignmentHandoverResponse = Schema.Struct({
  assignment: Assignment,
  contextPack: ContextPack,
  wake: WakeJob,
  revision: AuditSeq,
})
export type AssignmentHandoverResponse = typeof AssignmentHandoverResponse.Type

export const WakeDonePayload = Schema.Struct({
  opId: OpId,
  wakeId: WakeId,
})

export const WakeDoneResponse = Schema.Struct({
  wakeId: WakeId,
  cleared: Schema.Boolean,
  revision: Nat,
})
export type WakeDoneResponse = typeof WakeDoneResponse.Type

export const NoticeEmitPayload = Schema.Struct({
  noticeId: Id,
  trackId: opt(TrackId),
  kind: Text,
  summary: Text,
  evidence: Text,
})

export const NoticeEmitResponse = Schema.Struct({
  notice: Notice,
  duplicate: Schema.Boolean,
})

export const WorkspaceTrackView = Schema.Struct({
  track: Track,
  assignment: opt(Assignment),
  openPendings: Schema.Array(OpenPending),
  pendingReworks: Schema.Array(ActiveRejectedDeliver),
  wakes: Schema.Array(WakeJob),
})
export type WorkspaceTrackView = typeof WorkspaceTrackView.Type

export const WorkspaceView = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
  tracks: Schema.Array(WorkspaceTrackView),
  notices: Schema.Array(Notice),
})

export const AnchorSseEvent = Schema.Union([
  Schema.TaggedStruct('Connected', {
    workspaceId: WorkspaceId,
    revision: Nat,
  }),
  Schema.TaggedStruct('Invalidated', {
    workspaceId: WorkspaceId,
    keys: Schema.Array(Schema.String),
    revision: Nat,
  }),
  Schema.TaggedStruct('WakeDispatch', {
    workspaceId: WorkspaceId,
    job: WakeJob,
  }),
])
export type AnchorSseEvent = typeof AnchorSseEvent.Type

export const EventsQueryRole = Schema.Literals(['board', 'firstmate', 'mate'])
export type EventsQueryRole = typeof EventsQueryRole.Type
