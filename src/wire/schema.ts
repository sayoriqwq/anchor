import { Schema } from 'effect'

const opt = Schema.optionalKey
const encoder = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength
}

export const MAX_TEXT_UTF8_BYTES = 32_768
export const MAX_CONTINUITY_SUMMARY_BYTES = 4_096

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

export const ContinuitySummary = Utf8Text(MAX_CONTINUITY_SUMMARY_BYTES)
export type ContinuitySummary = typeof ContinuitySummary.Type

export const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9][\w.:-]{0,127}$/i))
export type Id = typeof Id.Type

export const Nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export type Nat = typeof Nat.Type

export const WorkspaceId = Id.pipe(Schema.brand('WorkspaceId'))
export type WorkspaceId = typeof WorkspaceId.Type

export const MateId = Id.pipe(Schema.brand('MateId'))
export type MateId = typeof MateId.Type

export const TrackId = Id.pipe(Schema.brand('TrackId'))
export type TrackId = typeof TrackId.Type

export const DecisionId = Id.pipe(Schema.brand('DecisionId'))
export type DecisionId = typeof DecisionId.Type

export const AskId = Id.pipe(Schema.brand('AskId'))
export type AskId = typeof AskId.Type

export const FollowupId = Id.pipe(Schema.brand('FollowupId'))
export type FollowupId = typeof FollowupId.Type

export const CoordId = Id.pipe(Schema.brand('CoordId'))
export type CoordId = typeof CoordId.Type

export const DeliverId = Id.pipe(Schema.brand('DeliverId'))
export type DeliverId = typeof DeliverId.Type

export const WakeId = Id.pipe(Schema.brand('WakeId'))
export type WakeId = typeof WakeId.Type

export const OpId = Id.pipe(Schema.brand('OpId'))
export type OpId = typeof OpId.Type

export const AuditSeq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('AuditSeq'))
export type AuditSeq = typeof AuditSeq.Type

export const Generation = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand('Generation'))
export type Generation = typeof Generation.Type

export const GenerationFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(Generation))

export const Station = Schema.Union([
  Schema.TaggedStruct('Firstmate', {}),
  Schema.TaggedStruct('Mate', { mateId: MateId }),
]).annotate({ identifier: 'Station' })
export type Station = typeof Station.Type

export const Caller = Schema.Union([
  Schema.TaggedStruct('Board', {}),
  Schema.TaggedStruct('Firstmate', { leaseGen: Generation }),
  Schema.TaggedStruct('Mate', { mateId: MateId, generation: Generation }),
  Schema.TaggedStruct('NoticeOnly', {}),
]).annotate({ identifier: 'Caller' })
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
]).annotate({ identifier: 'FaultCode' })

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

export const MateStatus = Schema.Literals(['active', 'ended'])
export type MateStatus = typeof MateStatus.Type

export const MateContinuity = Schema.Struct({
  summary: ContinuitySummary,
  refs: Schema.Array(Text),
}).annotate({ identifier: 'MateContinuity' })
export type MateContinuity = typeof MateContinuity.Type

export const Mate = Schema.Struct({
  mateId: MateId,
  mandate: Text,
  standing: Schema.Boolean,
  status: MateStatus,
  continuity: opt(MateContinuity),
}).annotate({ identifier: 'Mate' })
export type Mate = typeof Mate.Type

export const TrackStatus = Schema.Literals(['active', 'retired'])
export type TrackStatus = typeof TrackStatus.Type

export const Track = Schema.Struct({
  trackId: TrackId,
  mateId: MateId,
  title: Text,
  status: TrackStatus,
  summary: opt(Text),
}).annotate({ identifier: 'Track' })
export type Track = typeof Track.Type

export const DispatchInput = Schema.Struct({
  mateId: MateId,
  instruction: Text,
  preset: opt(Id),
})
export type DispatchInput = typeof DispatchInput.Type

const CliHostBinding = Schema.Union([
  Schema.TaggedStruct('Pi', {
    sessionFile: Text,
    herdrTabId: opt(Text),
  }),
  Schema.TaggedStruct('AgyCli', {
    herdrTabId: Text,
    conversationId: opt(Text),
  }),
]).annotate({ identifier: 'CliHostBinding' })

const AppHostBinding = Schema.Union([
  Schema.TaggedStruct('CodexApp', { threadId: Text, cwd: Text }),
  Schema.TaggedStruct('AntigravityApp', { conversationId: Text, workspace: Text }),
]).annotate({ identifier: 'AppHostBinding' })

export const HostBinding = Schema.Union([CliHostBinding, AppHostBinding]).annotate({ identifier: 'HostBinding' })
export type HostBinding = typeof HostBinding.Type

export const ManagedCliHandle = Schema.Struct({
  ownedByDaemon: Schema.Literal(true),
  binding: CliHostBinding,
}).annotate({ identifier: 'ManagedCliHandle' })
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
]).annotate({ identifier: 'AssignmentState' })
export type AssignmentState = typeof AssignmentState.Type

export const Assignment = Schema.Struct({
  mateId: MateId,
  generation: Generation,
  state: AssignmentState,
  updatedAt: Nat,
}).annotate({ identifier: 'Assignment' })
export type Assignment = typeof Assignment.Type

export const DecisionDraft = Schema.Struct({
  decisionId: DecisionId,
  trackId: opt(TrackId),
  mateId: opt(MateId),
  quote: Text,
  note: opt(Text),
  heavy: Schema.Boolean,
  supersedes: opt(DecisionId),
}).annotate({ identifier: 'DecisionDraft' })
export type DecisionDraft = typeof DecisionDraft.Type

export const Decision = Schema.Struct({
  decisionId: DecisionId,
  trackId: opt(TrackId),
  mateId: opt(MateId),
  quote: Text,
  note: opt(Text),
  heavy: Schema.Boolean,
  supersedes: opt(DecisionId),
  at: Nat,
}).annotate({ identifier: 'Decision' })
export type Decision = typeof Decision.Type

const PresetHostKind = Schema.Literals([
  'Pi',
  'AgyCli',
  'CodexApp',
  'AntigravityApp',
])

export const PresetModelSnapshot = Schema.Struct({
  preset: opt(Id),
  host: PresetHostKind,
  provider: opt(Text),
  model: opt(Text),
  thinkingLevel: opt(Text),
  command: opt(Text),
  args: Text.pipe(Schema.Array, opt),
})
export type PresetModelSnapshot = typeof PresetModelSnapshot.Type

export const AuditEntry = Schema.Struct({
  seq: AuditSeq,
  verb: Schema.String,
  mateId: opt(MateId),
  trackId: opt(TrackId),
  caller: Schema.NullOr(Caller),
  payload: Schema.Unknown,
  at: Nat,
}).annotate({ identifier: 'AuditEntry' })
export type AuditEntry = typeof AuditEntry.Type

export const DecisionContextItem = Schema.Union([
  Schema.TaggedStruct('Full', { decision: Decision }),
  Schema.TaggedStruct('Summary', { decisionId: DecisionId, summary: Text, readRef: Text }),
]).annotate({ identifier: 'DecisionContextItem' })
export type DecisionContextItem = typeof DecisionContextItem.Type

export const WakeTarget = Schema.Union([
  Schema.TaggedStruct('Firstmate', { leaseGen: Generation }),
  Schema.TaggedStruct('Mate', { mateId: MateId, generation: Generation }),
]).annotate({ identifier: 'WakeTarget' })
export type WakeTarget = typeof WakeTarget.Type

export const EntryVia = Schema.Literals(['board', 'firstmate', 'mate'])
export type EntryVia = typeof EntryVia.Type

export const FirstmateLease = Schema.Struct({
  leaseGen: Generation,
  holderId: Text,
  sessionFile: opt(Text),
  acquiredAt: Nat,
}).annotate({ identifier: 'FirstmateLease' })
export type FirstmateLease = typeof FirstmateLease.Type

export const AskOption = Schema.Struct({
  id: Id,
  label: Text,
  tradeoff: Text,
}).annotate({ identifier: 'AskOption' })
export type AskOption = typeof AskOption.Type

export const AskReply = Schema.Struct({
  via: EntryVia,
  quote: Text,
  origin: opt(Text),
  selectedOptionId: opt(Id),
  answeredVersion: Generation,
  answeredAt: Nat,
}).annotate({ identifier: 'AskReply' })
export type AskReply = typeof AskReply.Type

export const AskCancel = Schema.Struct({
  reason: Text,
  supersededBy: opt(AskId),
  cancelledAt: Nat,
}).annotate({ identifier: 'AskCancel' })
export type AskCancel = typeof AskCancel.Type

export const AskState = Schema.Union([
  Schema.TaggedStruct('Open', {}),
  Schema.TaggedStruct('Answered', { reply: AskReply }),
  Schema.TaggedStruct('Cancelled', { cancel: AskCancel }),
]).annotate({ identifier: 'AskState' })
export type AskState = typeof AskState.Type

export const Ask = Schema.Struct({
  askId: AskId,
  version: Generation,
  asker: Station,
  trackId: opt(TrackId),
  question: Text,
  options: Schema.Array(AskOption),
  state: AskState,
  createdAt: Nat,
  updatedAt: Nat,
}).annotate({ identifier: 'Ask' })
export type Ask = typeof Ask.Type

export const FollowupStatus = Schema.Literals(['unclaimed', 'in_progress', 'resolved'])
export type FollowupStatus = typeof FollowupStatus.Type

export const Followup = Schema.Struct({
  followupId: FollowupId,
  askId: AskId,
  owner: Station,
  trackId: opt(TrackId),
  summary: Text,
  replyQuote: Text,
  status: FollowupStatus,
  disposition: opt(Text),
  linkedCoordId: opt(CoordId),
  linkedDeliverId: opt(Id),
  createdAt: Nat,
  updatedAt: Nat,
}).annotate({ identifier: 'Followup' })
export type Followup = typeof Followup.Type

const CoordState = Schema.Union([
  Schema.TaggedStruct('Open', {}),
  Schema.TaggedStruct('Responded', { response: Text, respondedAt: Nat }),
  Schema.TaggedStruct('Cancelled', { reason: Text, cancelledAt: Nat }),
]).annotate({ identifier: 'CoordState' })

export const Coordination = Schema.Struct({
  coordId: CoordId,
  requesterMateId: MateId,
  trackId: opt(TrackId),
  summary: Text,
  relatedAskId: opt(AskId),
  state: CoordState,
  createdAt: Nat,
  updatedAt: Nat,
}).annotate({ identifier: 'Coordination' })
export type Coordination = typeof Coordination.Type

export const DeliverRecipient = Schema.Literals(['user', 'firstmate'])
export type DeliverRecipient = typeof DeliverRecipient.Type

const DeliverTurn = Schema.Literals(['user', 'firstmate', 'mate'])

export const DeliverProgressEntry = Schema.Union([
  Schema.TaggedStruct('EvidenceRequested', {
    by: DeliverRecipient,
    via: EntryVia,
    request: Text,
    returnTo: DeliverRecipient,
    at: Nat,
  }),
  Schema.TaggedStruct('EvidenceProvided', {
    note: Text,
    evidence: Schema.Array(Text),
    returnedTo: DeliverRecipient,
    at: Nat,
  }),
  Schema.TaggedStruct('EscalatedToUser', {
    note: opt(Text),
    at: Nat,
  }),
]).annotate({ identifier: 'DeliverProgressEntry' })
export type DeliverProgressEntry = typeof DeliverProgressEntry.Type

const DeliverReworkWaiver = Schema.Struct({
  disposition: Text,
  via: EntryVia,
  quote: opt(Text),
  waivedAt: Nat,
}).annotate({ identifier: 'DeliverReworkWaiver' })

export const DeliverState = Schema.Union([
  Schema.TaggedStruct('Open', {
    currentTurn: DeliverTurn,
  }),
  Schema.TaggedStruct('Accepted', {
    judgedBy: Schema.Literal('user'),
    via: EntryVia,
    quote: opt(Text),
    note: opt(Text),
    settledAt: Nat,
  }),
  Schema.TaggedStruct('Rejected', {
    judgedBy: DeliverRecipient,
    via: EntryVia,
    reason: Text,
    quote: opt(Text),
    settledAt: Nat,
    waived: opt(DeliverReworkWaiver),
  }),
  Schema.TaggedStruct('Cancelled', {
    reason: Text,
    cancelledAt: Nat,
  }),
]).annotate({ identifier: 'DeliverState' })
export type DeliverState = typeof DeliverState.Type

export const Deliver = Schema.Struct({
  deliverId: DeliverId,
  trackId: TrackId,
  mateId: MateId,
  to: DeliverRecipient,
  body: Text,
  evidence: Schema.Array(Text),
  assumptions: Schema.Array(Text),
  reworkOf: opt(DeliverId),
  progression: Schema.Array(DeliverProgressEntry),
  state: DeliverState,
  createdAt: Nat,
  updatedAt: Nat,
}).annotate({ identifier: 'Deliver' })
export type Deliver = typeof Deliver.Type

export const ContextPack = Schema.Struct({
  mate: Mate,
  track: opt(Track),
  callbackHint: Text,
  instruction: Text,
  heavyDecisions: Schema.Array(DecisionContextItem),
  openAsks: Schema.Array(Ask),
  unresolvedFollowups: Schema.Array(Followup),
  openCoords: Schema.Array(Coordination),
  openDelivers: Schema.Array(Deliver),
  reworkObligations: Schema.Array(Deliver),
  truncated: Schema.Boolean,
  utf8BudgetBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(MAX_TEXT_UTF8_BYTES),
  ),
}).annotate({ identifier: 'ContextPack' })
export type ContextPack = typeof ContextPack.Type

export const InboxItem = Schema.Union([
  Schema.TaggedStruct('AskWaitingUser', {
    askId: AskId,
    asker: Station,
    trackId: opt(TrackId),
    question: Text,
  }),
  Schema.TaggedStruct('DeliverWaitingUser', {
    deliverId: DeliverId,
    trackId: TrackId,
    mateId: MateId,
    body: Text,
    assumptions: Schema.Array(Text),
  }),
  Schema.TaggedStruct('WakeNeedsRelay', {
    wakeId: WakeId,
    target: WakeTarget,
    reason: Text,
    message: Text,
  }),
  Schema.TaggedStruct('WakeUnknownCheck', {
    wakeId: WakeId,
    target: WakeTarget,
    reason: Text,
    queueId: opt(Text),
  }),
  Schema.TaggedStruct('NoticeUnacked', {
    noticeId: Id,
    trackId: opt(TrackId),
    kind: Text,
    summary: Text,
  }),
]).annotate({ identifier: 'InboxItem' })
export type InboxItem = typeof InboxItem.Type

export const WaitingItem = Schema.Union([
  Schema.TaggedStruct('WaitingUserAnswer', {
    askId: AskId,
    asker: Station,
    trackId: opt(TrackId),
  }),
  Schema.TaggedStruct('WaitingFollowup', {
    followupId: FollowupId,
    askId: AskId,
    owner: Station,
    status: Schema.Literals(['unclaimed', 'in_progress']),
    trackId: opt(TrackId),
    summary: Text,
  }),
  Schema.TaggedStruct('WaitingFirstmateCoord', {
    coordId: CoordId,
    requesterMateId: MateId,
    trackId: opt(TrackId),
    summary: Text,
  }),
  Schema.TaggedStruct('WaitingFirstmateReview', {
    deliverId: DeliverId,
    trackId: TrackId,
    mateId: MateId,
  }),
  Schema.TaggedStruct('WaitingUserAcceptance', {
    deliverId: DeliverId,
    trackId: TrackId,
    mateId: MateId,
  }),
  Schema.TaggedStruct('WaitingMateEvidence', {
    deliverId: DeliverId,
    trackId: TrackId,
    mateId: MateId,
  }),
  Schema.TaggedStruct('WaitingMateRework', {
    deliverId: DeliverId,
    trackId: TrackId,
    mateId: MateId,
    reason: Text,
  }),
]).annotate({ identifier: 'WaitingItem' })
export type WaitingItem = typeof WaitingItem.Type

export const WakeCause = Schema.Union([
  Schema.TaggedStruct('Boot', { auditSeq: AuditSeq }),
  Schema.TaggedStruct('ExplicitWake', { opId: OpId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('AskReply', { askId: AskId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('CoordOpen', { coordId: CoordId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('CoordRespond', { coordId: CoordId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('DeliverSubmit', { deliverId: DeliverId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('DeliverEvidence', { deliverId: DeliverId, auditSeq: AuditSeq }),
  Schema.TaggedStruct('DeliverSettle', { deliverId: DeliverId, auditSeq: AuditSeq }),
]).annotate({ identifier: 'WakeCause' })
export type WakeCause = typeof WakeCause.Type

export const WakeStatus = Schema.Union([
  Schema.TaggedStruct('Queued', {}),
  Schema.TaggedStruct('Sending', { claimedAt: Nat }),
  Schema.TaggedStruct('UnknownCheck', {
    reason: Text,
    queueId: opt(Text),
  }),
  Schema.TaggedStruct('NeedsRelay', { reason: Text }),
]).annotate({ identifier: 'WakeStatus' })
export type WakeStatus = typeof WakeStatus.Type

export const WakeAuthority = Schema.Literals(['context-only', 'has-user-quote']).annotate({
  identifier: 'WakeAuthority',
})
export type WakeAuthority = typeof WakeAuthority.Type

export const WakeJob = Schema.Struct({
  wakeId: WakeId,
  target: WakeTarget,
  cause: WakeCause,
  authority: opt(WakeAuthority),
  message: Text,
  urgent: Schema.Boolean,
  status: WakeStatus,
}).annotate({ identifier: 'WakeJob' })
export type WakeJob = typeof WakeJob.Type

export const Notice = Schema.Struct({
  noticeId: Id,
  workspace: WorkspaceId,
  trackId: opt(TrackId),
  kind: Text,
  summary: Text,
  evidence: Text,
}).annotate({ identifier: 'Notice' })
export type Notice = typeof Notice.Type

export const NudgePreference = Schema.Literals(['on', 'urgent-only', 'off'])
export type NudgePreference = typeof NudgePreference.Type

export const WorkspaceConfig = Schema.Struct({
  workspaceId: WorkspaceId,
  nudgePreference: opt(NudgePreference),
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
}).annotate({ identifier: 'DaemonStatus' })
export type DaemonStatus = typeof DaemonStatus.Type

export const MateCreatePayload = Schema.Struct({
  opId: OpId,
  mateId: MateId,
  mandate: Text,
  standing: Schema.Boolean,
  continuity: opt(MateContinuity),
})
export type MateCreatePayload = typeof MateCreatePayload.Type

export const MateCreateResponse = Schema.Struct({
  mate: Mate,
  revision: AuditSeq,
})
export type MateCreateResponse = typeof MateCreateResponse.Type

export const MateUpdatePayload = Schema.Struct({
  opId: OpId,
  mandate: opt(Text),
  standing: opt(Schema.Boolean),
  continuity: opt(MateContinuity),
})
export type MateUpdatePayload = typeof MateUpdatePayload.Type

export const MateUpdateResponse = Schema.Struct({
  mate: Mate,
  revision: AuditSeq,
})
export type MateUpdateResponse = typeof MateUpdateResponse.Type

const PresenceStatus = Schema.Literals(['online', 'busy', 'stale', 'offline'])

export const StationPresence = Schema.Struct({
  status: PresenceStatus,
  lastSeenAt: opt(Nat),
}).annotate({ identifier: 'StationPresence' })
export type StationPresence = typeof StationPresence.Type

export const WorkspaceMateView = Schema.Struct({
  mate: Mate,
  activeTrack: opt(Track),
  retiredTracks: Schema.Array(Track),
  assignment: opt(Assignment),
  presence: opt(StationPresence),
  wakes: Schema.Array(WakeJob),
}).annotate({ identifier: 'WorkspaceMateView' })
export type WorkspaceMateView = typeof WorkspaceMateView.Type

export const MateShowResponse = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
  mate: Mate,
  activeTrack: opt(Track),
  retiredTracks: Schema.Array(Track),
  assignment: opt(Assignment),
  wakes: Schema.Array(WakeJob),
})
export type MateShowResponse = typeof MateShowResponse.Type

export const TrackOpenPayload = Schema.Struct({
  opId: OpId,
  trackId: TrackId,
  title: Text,
  mateId: opt(MateId),
  summary: opt(Text),
})
export type TrackOpenPayload = typeof TrackOpenPayload.Type

export const TrackOpenResponse = Schema.Struct({
  mate: Mate,
  track: Track,
  revision: AuditSeq,
})
export type TrackOpenResponse = typeof TrackOpenResponse.Type

export const TrackSummaryPayload = Schema.Struct({
  opId: OpId,
  summary: Text,
})
export type TrackSummaryPayload = typeof TrackSummaryPayload.Type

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

export const AssignmentAttachPayload = Schema.Struct({
  opId: OpId,
  binding: HostBinding,
  instruction: opt(Text),
})
export type AssignmentAttachPayload = typeof AssignmentAttachPayload.Type

export const AssignmentAttachResponse = Schema.Struct({
  assignment: Assignment,
  callbackHint: Text,
  contextPack: opt(ContextPack),
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type AssignmentAttachResponse = typeof AssignmentAttachResponse.Type

export const AssignmentBindSessionPayload = Schema.Struct({
  opId: OpId,
  conversationId: Text,
})
export type AssignmentBindSessionPayload = typeof AssignmentBindSessionPayload.Type

export const AssignmentBindSessionResponse = Schema.Struct({
  assignment: Assignment,
  revision: AuditSeq,
})
export type AssignmentBindSessionResponse = typeof AssignmentBindSessionResponse.Type

export const PresenceReportPayload = Schema.Struct({
  status: Schema.Literals(['online', 'busy']),
})
export type PresenceReportPayload = typeof PresenceReportPayload.Type

export const PresenceReportResponse = Schema.Struct({
  station: Station,
  presence: StationPresence,
})
export type PresenceReportResponse = typeof PresenceReportResponse.Type

export const WakeDonePayload = Schema.Struct({
  opId: OpId,
  wakeId: WakeId,
})
export type WakeDonePayload = typeof WakeDonePayload.Type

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
export type NoticeEmitPayload = typeof NoticeEmitPayload.Type

export const NoticeEmitResponse = Schema.Struct({
  notice: Notice,
  duplicate: Schema.Boolean,
})

export const NoticeAckPayload = Schema.Struct({
  opId: OpId,
})
export type NoticeAckPayload = typeof NoticeAckPayload.Type

export const NoticeAckResponse = Schema.Struct({
  noticeId: Id,
  acked: Schema.Boolean,
  revision: Nat,
})
export type NoticeAckResponse = typeof NoticeAckResponse.Type

export const LeaseAcquirePayload = Schema.Struct({
  opId: OpId,
  holderId: Text,
  sessionFile: opt(Text),
  takeover: opt(Schema.Boolean),
})
export type LeaseAcquirePayload = typeof LeaseAcquirePayload.Type

export const LeaseAcquireResponse = Schema.Struct({
  lease: FirstmateLease,
  acquired: Schema.Boolean,
  yieldedTo: opt(Text),
  previousHolderId: opt(Text),
  revision: Nat,
})
export type LeaseAcquireResponse = typeof LeaseAcquireResponse.Type

export const LeaseReleasePayload = Schema.Struct({
  opId: OpId,
})
export type LeaseReleasePayload = typeof LeaseReleasePayload.Type

export const LeaseReleaseResponse = Schema.Struct({
  released: Schema.Boolean,
  revision: Nat,
})
export type LeaseReleaseResponse = typeof LeaseReleaseResponse.Type

export const AskOpenPayload = Schema.Struct({
  opId: OpId,
  askId: AskId,
  trackId: opt(TrackId),
  question: Text,
  options: AskOption.pipe(Schema.Array, opt),
})
export type AskOpenPayload = typeof AskOpenPayload.Type

export const AskOpenResponse = Schema.Struct({
  ask: Ask,
  revision: AuditSeq,
})
export type AskOpenResponse = typeof AskOpenResponse.Type

export const FollowupDraft = Schema.Struct({
  followupId: FollowupId,
  owner: opt(Station),
  trackId: opt(TrackId),
  summary: Text,
})
export type FollowupDraft = typeof FollowupDraft.Type

export const AskReplyPayload = Schema.Struct({
  opId: OpId,
  expectedVersion: Generation,
  quote: Text,
  origin: opt(Text),
  selectedOptionId: opt(Id),
  followups: FollowupDraft.pipe(Schema.Array, opt),
  decisions: DecisionDraft.pipe(Schema.Array, opt),
  wakeRequester: opt(Schema.Boolean),
})
export type AskReplyPayload = typeof AskReplyPayload.Type

export const AskReplyResponse = Schema.Struct({
  ask: Ask,
  followups: Schema.Array(Followup),
  decisions: Schema.Array(Decision),
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type AskReplyResponse = typeof AskReplyResponse.Type

export const AskCancelPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
  supersededBy: opt(AskId),
})
export type AskCancelPayload = typeof AskCancelPayload.Type

export const AskCancelResponse = Schema.Struct({
  ask: Ask,
  revision: AuditSeq,
})
export type AskCancelResponse = typeof AskCancelResponse.Type

export const AskReopenPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
})
export type AskReopenPayload = typeof AskReopenPayload.Type

export const AskReopenResponse = Schema.Struct({
  ask: Ask,
  revision: AuditSeq,
})
export type AskReopenResponse = typeof AskReopenResponse.Type

export const FollowupUpdatePayload = Schema.Struct({
  opId: OpId,
  status: Schema.Literals(['in_progress', 'resolved']),
  disposition: opt(Text),
  linkedCoordId: opt(CoordId),
  linkedDeliverId: opt(Id),
})
export type FollowupUpdatePayload = typeof FollowupUpdatePayload.Type

export const FollowupUpdateResponse = Schema.Struct({
  followup: Followup,
  revision: AuditSeq,
})
export type FollowupUpdateResponse = typeof FollowupUpdateResponse.Type

export const CoordOpenPayload = Schema.Struct({
  opId: OpId,
  coordId: CoordId,
  trackId: opt(TrackId),
  summary: Text,
  relatedAskId: opt(AskId),
})
export type CoordOpenPayload = typeof CoordOpenPayload.Type

export const CoordOpenResponse = Schema.Struct({
  coord: Coordination,
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type CoordOpenResponse = typeof CoordOpenResponse.Type

export const CoordRespondPayload = Schema.Struct({
  opId: OpId,
  response: Text,
})
export type CoordRespondPayload = typeof CoordRespondPayload.Type

export const CoordRespondResponse = Schema.Struct({
  coord: Coordination,
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type CoordRespondResponse = typeof CoordRespondResponse.Type

export const CoordCancelPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
})
export type CoordCancelPayload = typeof CoordCancelPayload.Type

export const CoordCancelResponse = Schema.Struct({
  coord: Coordination,
  revision: AuditSeq,
})
export type CoordCancelResponse = typeof CoordCancelResponse.Type

export const DecisionRecordPayload = Schema.Struct({
  opId: OpId,
  items: Schema.NonEmptyArray(DecisionDraft),
})
export type DecisionRecordPayload = typeof DecisionRecordPayload.Type

export const DecisionRecordResponse = Schema.Struct({
  decisions: Schema.Array(Decision),
  revision: AuditSeq,
})
export type DecisionRecordResponse = typeof DecisionRecordResponse.Type

export const DecisionListResponse = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
  decisions: Schema.Array(Decision),
})
export type DecisionListResponse = typeof DecisionListResponse.Type

export const DecisionExportResponse = Schema.Struct({
  workspaceId: WorkspaceId,
  trackId: opt(TrackId),
  revision: Nat,
  activeDecisions: Schema.Array(Decision),
  allDecisions: Schema.Array(Decision),
})
export type DecisionExportResponse = typeof DecisionExportResponse.Type

export const AuditListResponse = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
  entries: Schema.Array(AuditEntry),
  nextAfterSeq: opt(AuditSeq),
})
export type AuditListResponse = typeof AuditListResponse.Type

export const BooleanFlagFromString = Schema.Literals(['true', 'false'])
export const NatFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(Nat))

export const WakeSendPayload = Schema.Struct({
  opId: OpId,
  target: Station,
  agentStatement: opt(Text),
  userQuote: opt(Text),
  quoteOrigin: opt(Text),
  urgent: opt(Schema.Boolean),
})
export type WakeSendPayload = typeof WakeSendPayload.Type

export const WakeSendResponse = Schema.Struct({
  wake: WakeJob,
  revision: AuditSeq,
})
export type WakeSendResponse = typeof WakeSendResponse.Type

export const DeliverSubmitPayload = Schema.Struct({
  opId: OpId,
  deliverId: DeliverId,
  trackId: TrackId,
  to: DeliverRecipient,
  body: Text,
  evidence: Schema.Array(Text),
  assumptions: Schema.Array(Text),
  reworkOf: opt(DeliverId),
})
export type DeliverSubmitPayload = typeof DeliverSubmitPayload.Type

export const DeliverSubmitResponse = Schema.Struct({
  deliver: Deliver,
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type DeliverSubmitResponse = typeof DeliverSubmitResponse.Type

export const DeliverEvidencePayload = Schema.Union([
  Schema.TaggedStruct('Request', {
    opId: OpId,
    request: Text,
    quote: opt(Text),
  }),
  Schema.TaggedStruct('Provide', {
    opId: OpId,
    note: Text,
    evidence: Schema.Array(Text),
  }),
])
export type DeliverEvidencePayload = typeof DeliverEvidencePayload.Type

export const DeliverEvidenceResponse = Schema.Struct({
  deliver: Deliver,
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type DeliverEvidenceResponse = typeof DeliverEvidenceResponse.Type

export const DeliverEscalatePayload = Schema.Struct({
  opId: OpId,
  note: opt(Text),
})
export type DeliverEscalatePayload = typeof DeliverEscalatePayload.Type

export const DeliverEscalateResponse = Schema.Struct({
  deliver: Deliver,
  revision: AuditSeq,
})
export type DeliverEscalateResponse = typeof DeliverEscalateResponse.Type

export const DeliverVerdict = Schema.Union([
  Schema.TaggedStruct('Accept', {
    judgedBy: Schema.Literal('user'),
    quote: opt(Text),
    note: opt(Text),
  }),
  Schema.TaggedStruct('Reject', {
    judgedBy: DeliverRecipient,
    reason: Text,
    quote: opt(Text),
  }),
])
export type DeliverVerdict = typeof DeliverVerdict.Type

export const DeliverSettlePayload = Schema.Struct({
  opId: OpId,
  verdict: DeliverVerdict,
  decisions: DecisionDraft.pipe(Schema.Array, opt),
})
export type DeliverSettlePayload = typeof DeliverSettlePayload.Type

export const DeliverSettleResponse = Schema.Struct({
  deliver: Deliver,
  decisions: Schema.Array(Decision),
  wake: opt(WakeJob),
  revision: AuditSeq,
})
export type DeliverSettleResponse = typeof DeliverSettleResponse.Type

export const DeliverCancelPayload = Schema.Union([
  Schema.TaggedStruct('Withdraw', {
    opId: OpId,
    reason: Text,
  }),
  Schema.TaggedStruct('WaiveRework', {
    opId: OpId,
    judgedBy: Schema.Literal('user'),
    disposition: Text,
    quote: opt(Text),
  }),
])
export type DeliverCancelPayload = typeof DeliverCancelPayload.Type

export const DeliverCancelResponse = Schema.Struct({
  deliver: Deliver,
  revision: AuditSeq,
})
export type DeliverCancelResponse = typeof DeliverCancelResponse.Type

export const DeliverReopenPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
  quote: opt(Text),
})
export type DeliverReopenPayload = typeof DeliverReopenPayload.Type

export const DeliverReopenResponse = Schema.Struct({
  deliver: Deliver,
  revision: AuditSeq,
})
export type DeliverReopenResponse = typeof DeliverReopenResponse.Type

export const TrackRetireCheckResponse = Schema.Struct({
  trackId: TrackId,
  canRetire: Schema.Boolean,
  revision: Nat,
  blockers: Schema.Array(Schema.String),
})
export type TrackRetireCheckResponse = typeof TrackRetireCheckResponse.Type

export const RuntimeResetPayload = Schema.Struct({
  opId: OpId,
})
export type RuntimeResetPayload = typeof RuntimeResetPayload.Type

export const RuntimeResetResponse = Schema.Struct({
  clearedLease: Schema.Boolean,
  clearedQueuedWakes: Nat,
  preservedUnknownChecks: Schema.Array(WakeJob),
  revision: AuditSeq,
})
export type RuntimeResetResponse = typeof RuntimeResetResponse.Type

export const TrackRetirePayload = Schema.Struct({
  opId: OpId,
  expectedRevision: Nat,
})
export type TrackRetirePayload = typeof TrackRetirePayload.Type

export const TrackRetireResponse = Schema.Struct({
  track: Track,
  clearedWakes: Nat,
  revision: AuditSeq,
})
export type TrackRetireResponse = typeof TrackRetireResponse.Type

export const AssignmentUnbindPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
})
export type AssignmentUnbindPayload = typeof AssignmentUnbindPayload.Type

export const AssignmentUnbindResponse = Schema.Struct({
  assignment: Assignment,
  releasedHandle: Schema.Boolean,
  cleanupFailedNoticeId: opt(Id),
  revision: AuditSeq,
})
export type AssignmentUnbindResponse = typeof AssignmentUnbindResponse.Type

export const MateEndPayload = Schema.Struct({
  opId: OpId,
  reason: Text,
})
export type MateEndPayload = typeof MateEndPayload.Type

export const MateEndResponse = Schema.Struct({
  mate: Mate,
  releasedHandle: Schema.Boolean,
  cleanupFailedNoticeId: opt(Id),
  revision: AuditSeq,
})
export type MateEndResponse = typeof MateEndResponse.Type

export const WorkspaceView = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
  firstmateLease: opt(FirstmateLease),
  firstmatePresence: opt(StationPresence),
  firstmateWakes: Schema.Array(WakeJob),
  mates: Schema.Array(WorkspaceMateView),
  asks: Schema.Array(Ask),
  followups: Schema.Array(Followup),
  coords: Schema.Array(Coordination),
  delivers: Schema.Array(Deliver),
  reworkObligations: Schema.Array(Deliver),
  notices: Schema.Array(Notice),
  inbox: Schema.Array(InboxItem),
  waiting: Schema.Array(WaitingItem),
}).annotate({ identifier: 'WorkspaceView' })
export type WorkspaceView = typeof WorkspaceView.Type

export const AuditOrder = Schema.Literals(['asc', 'desc']).annotate({ identifier: 'AuditOrder' })
export type AuditOrder = typeof AuditOrder.Type

export const OverviewWorkspaceEntry = Schema.Union([
  Schema.TaggedStruct('Ready', {
    workspaceId: WorkspaceId,
    rootPath: Text,
    view: WorkspaceView,
  }),
  Schema.TaggedStruct('Unavailable', {
    workspaceId: WorkspaceId,
    rootPath: Text,
    fault: Fault,
  }),
]).annotate({ identifier: 'OverviewWorkspaceEntry' })
export type OverviewWorkspaceEntry = typeof OverviewWorkspaceEntry.Type

export const OverviewResponse = Schema.Struct({
  daemon: DaemonStatus,
  workspaces: Schema.Array(OverviewWorkspaceEntry),
}).annotate({ identifier: 'OverviewResponse' })
export type OverviewResponse = typeof OverviewResponse.Type

export const LoopbackDescriptor = Schema.Struct({
  version: Schema.Literal('v1'),
  host: Schema.Literal('127.0.0.1'),
  port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
  token: Text,
  pid: Nat,
}).annotate({ identifier: 'LoopbackDescriptor' })
export type LoopbackDescriptor = typeof LoopbackDescriptor.Type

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
  Schema.TaggedStruct('NudgeBatch', {
    workspaceId: WorkspaceId,
    ids: Schema.Array(Schema.String),
    urgent: Schema.Boolean,
    count: Nat,
    headline: Schema.String,
  }),
])
export type AnchorSseEvent = typeof AnchorSseEvent.Type

export const EventsQueryRole = Schema.Literals(['board', 'firstmate', 'mate'])
export type EventsQueryRole = typeof EventsQueryRole.Type

export const GlobalEventsQueryRole = Schema.Literals(['desktop', 'observer'])
export type GlobalEventsQueryRole = typeof GlobalEventsQueryRole.Type

export const GlobalWorkspaceRevision = Schema.Struct({
  workspaceId: WorkspaceId,
  revision: Nat,
})
export type GlobalWorkspaceRevision = typeof GlobalWorkspaceRevision.Type

export const GlobalSseEvent = Schema.Union([
  Schema.TaggedStruct('Connected', {
    daemonPid: Nat,
    workspaces: Schema.Array(GlobalWorkspaceRevision),
  }),
  Schema.TaggedStruct('WorkspaceRegistered', {
    workspaceId: WorkspaceId,
    rootPath: Text,
  }),
  Schema.TaggedStruct('WorkspaceInvalidated', {
    workspaceId: WorkspaceId,
    revision: Nat,
    reason: Schema.Literals(['store', 'presence']),
  }),
  Schema.TaggedStruct('NudgeBatch', {
    workspaceId: WorkspaceId,
    ids: Schema.Array(Schema.String),
    urgent: Schema.Boolean,
    count: Nat,
    headline: Schema.String,
  }),
])
export type GlobalSseEvent = typeof GlobalSseEvent.Type
