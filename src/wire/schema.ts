// North@3581870 projects/anchor/{architecture,logbook,message,wake}.md — Wire v1, not the audit version.
import * as Data from 'effect/Data'
import * as S from 'effect/Schema'

export const version = 1
export const Text = S.String.check(S.isPattern(/\S/), S.isMaxLength(32_768))
export const Id = S.String.check(S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/))
export const TrackId = Id.pipe(S.brand('TrackId'))
export type TrackId = typeof TrackId.Type
export const PendingId = Id.pipe(S.brand('PendingId'))
export const ReturnId = Id.pipe(S.brand('ReturnId'))
export const EventId = Id.pipe(S.brand('EventId'))
export type EventId = typeof EventId.Type
export const Fingerprint = S.String.check(S.isPattern(/^[0-9a-f]{64}$/))
export const Nat = S.Int.check(S.isGreaterThanOrEqualTo(0))
export const Generation = S.Int.check(S.isGreaterThanOrEqualTo(1))
export const Lifetime = S.Literals(['one_shot', 'standing'])
export const Status = S.Literals(['active', 'parked', 'done'])
export const Target = S.Literals(['user', 'firstmate'])
export const Nudge = S.Literals(['on', 'urgent-only', 'off'])
export const Station = S.Union([S.TaggedStruct('Firstmate', {}), S.TaggedStruct('Mate', { trackId: TrackId })])
export type Station = typeof Station.Type
export const Delivery = S.Literals(['queue', 'steer'])
const opt = S.optionalKey
const track = { trackId: TrackId }
export const host = { host: Id, model: Text, preset: opt(Id), thinking: opt(Text) }
export const Notice = S.Struct({ noticeId: Id, workspace: Id, trackId: opt(TrackId), kind: Text, summary: Text, evidence: Text })
const speech = { agentContent: S.Struct({ form: S.Literals(['Fact', 'Inference', 'Proposal']), text: Text }) }
export const Envelope = S.Union([
  S.Struct({ ...speech, quotedUser: opt(S.Never), quotedOrigin: opt(S.Never) }),
  S.Struct({ ...speech, quotedUser: Text, quotedOrigin: Text }),
])
export type Envelope = typeof Envelope.Type
export const Question = S.Union([
  S.Struct({ kind: S.Literal('decision'), target: S.Literal('user'), message: Text, basis: Text,
    options: S.NonEmptyArray(S.Struct({ choice: Text, cost: Text })) }),
  S.Struct({ kind: S.Literal('blocked'), target: Target, message: Text, evidence: opt(Text) }),
])
const item = { ...track, id: Id, at: Nat }
const callback = { ...item, mode: S.Literal('queue') }
export const Letter = S.Union([
  S.TaggedStruct('Tell', { ...item, mode: Delivery, envelope: Envelope, senderGeneration: Generation }),
  S.TaggedStruct('Brief', { ...item, mode: S.Literal('queue'), generation: Generation, title: Text, approvalIds: S.Array(Id) }),
])
export type Letter = typeof Letter.Type
export const Item = S.Union([
  Letter,
  S.TaggedStruct('PendingOpen', { ...callback, pendingId: PendingId, question: Question }),
  S.TaggedStruct('PendingResolved', { ...callback, pendingId: PendingId, resolution: Text }),
  S.TaggedStruct('ReturnSubmitted', { ...callback, returnId: ReturnId, message: Text, reportEventId: EventId }),
  S.TaggedStruct('ReturnRejected', { ...callback, returnId: ReturnId, reason: Text, userBasis: Text, origin: Text }),
])
export type Item = typeof Item.Type
export const Pull = S.Struct({ station: Station, generation: Generation, queue: S.Array(Item), steer: S.Array(Item) })
export const Decision = S.Struct({ decisionId: Id, message: Text, weight: S.Literals(['heavy', 'light']),
  basis: Text, origin: Text, inferred: S.Boolean, supersedes: opt(Id) })
export const DriftLayer = S.Literals(['L0', 'L1', 'L2', 'L3', 'local'])
export const DriftProduct = S.Literals(['North', 'Anchor', 'Flow', 'Kit', 'consumer'])
export const DriftStatus = S.Literals(['open', 'verified', 'recurred', 'retired'])
export const Drift = S.Struct({
  driftId: Id, expected: Text, actual: Text, evidence: Text,
  epistemic: S.Literals(['Fact', 'Inference']),
  layer: opt(DriftLayer), product: opt(DriftProduct),
})
export const Approval = S.Struct({ approvalId: Id, action: Text, work: Text, conditions: Text, validity: Text,
  userQuote: Text, origin: Text, onlyGeneration: opt(Generation) })
export const Judgment = S.Struct({ outcome: S.Literals(['accepted', 'rejected']), userBasis: Text, origin: Text, reason: Text })
export const Report = S.Struct({ message: Text, evidence: Text, waitingFor: opt(Text), next: opt(Text),
  coverage: opt(S.Array(S.Struct({ scope: S.Literals(['Agreed', 'Implied', 'Outside']), subject: Text, done: S.Boolean }))) })
export const Review = S.Union([S.TaggedStruct('None', {}), S.TaggedStruct('Digested', { lesson: Text }),
  S.TaggedStruct('Drifts', { ids: S.NonEmptyArray(Id) }), S.TaggedStruct('Skipped', { userBasis: Text })])
export const Remaining = S.Union([S.TaggedStruct('NoneRemaining', {}),
  S.TaggedStruct('Transferred', { to: Station, location: Text })])
export const Echo = S.Struct({ endpoint: Text, workspace: Id, daemonId: Id, trackId: TrackId, offerId: Id })
const offer = { ...track, ...host, claim: Fingerprint, expectedGeneration: Nat }
export const driverFields = { launchMode: opt(S.Literals(['interactive', 'headless'])), effort: opt(Id) }
const launch = { ...track, ...driverFields, host: opt(Id), model: opt(Text), preset: opt(Id), thinking: opt(Text), conversation: opt(Id) }
export const Bucket = S.Struct({ batchId: Id, items: S.NonEmptyArray(Id) })
export const Admission = S.Literals(['accepted', 'rejected', 'unknown'])
export type Admission = typeof Admission.Type
export const StatusResult = S.Struct({ wire: S.Literal(version), daemonId: Id, pid: Generation })
export const LeaseResult = S.Struct({ role: S.Literals(['firstmate', 'observer']), generation: Generation })
export const NudgeResult = S.Struct({
  batch: S.NullOr(S.Struct({ level: S.Literals(['request', 'done']), keys: S.Array(Id) })),
  retryAfterMs: opt(Generation),
})
export const OperationResult = S.Union([
  S.Struct({ committed: S.Literal(false) }),
  S.Struct({ committed: S.Literal(true), result: S.Json, followUp: opt(S.Json) }),
])
export const ViewSummary = S.Struct({
  workspace: Id, daemonId: Id, degraded: S.NullOr(Text),
  role: S.Literals(['operator', 'observer', 'firstmate', 'mate']),
  station: S.NullOr(Station), lease: S.Json,
  inbox: S.Array(S.Json), now: S.Array(S.Json),
  deliveries: S.Array(S.Json), cleanup: S.Array(S.Json),
})
export const TellResult = S.Struct({ station: Station, item: Id })
function verb<const V extends string, const F extends S.Struct.Fields>(name: V, fields: F) {
  return S.Struct({ verb: S.Literal(name), ...fields })
}
export const Read = S.Union([
  verb('workspace.get', {}), verb('session.get', track), verb('endpoint', {}), verb('view', {}), verb('history', { trackId: opt(TrackId) }),
  verb('operation.get', { id: Id }), verb('mailbox.pull', {}), verb('identity', {}),
  verb('retire.preview', track), verb('decision.list', track), verb('approval.list', track),
  verb('drift.list', { trackId: opt(TrackId) }), verb('mailbox.review', { batchId: Id }),
])
export type Read = typeof Read.Type
export const Write = S.Union([
  verb('session.set', { ...track, conversation: Id }),
  verb('workspace.init', { name: Id, nudge: opt(Nudge), returns: opt(Target) }),
  verb('workspace.set', { nudge: opt(Nudge), returns: opt(Target) }),
  verb('branch.invite', { ...track, title: Text, model: Text, session: Id, claim: Fingerprint }),
  verb('assignment.refresh', { ...track, expectedGeneration: Generation }),
  verb('lease.acquire', { claim: Fingerprint, holder: Id, host: Id, session: Text, takeover: opt(Generation) }),
  verb('lease.release', {}), verb('nudge.calibrate', {}), verb('nudge.collect', {}),
  verb('heartbeat', { seq: Generation, state: S.Literals(['busy', 'idle', 'unknown']) }),
  verb('track.open', { ...track, title: Text, lifetime: Lifetime, status: S.Literals(['active', 'parked']) }),
  verb('track.status', { ...track, status: Status, reason: Text }),
  verb('track.lifetime', { ...track, lifetime: Lifetime, reason: Text }),
  verb('phase.close', { ...track, summary: Text, review: Review, evidence: Text, cleanup: Text }),
  verb('track.retire', { ...track, reason: Text, review: Review, remaining: Remaining }),
  verb('assignment.dispatch', { ...launch, expectedGeneration: opt(Nat) }),
  verb('assignment.attach', offer), verb('assignment.handover', { ...offer, takeoverBasis: Text }),
  verb('assignment.handover', { ...launch, mode: S.Literal('managed'), expectedGeneration: Generation, takeoverBasis: Text }),
  verb('assignment.resume', { ...track, expectedGeneration: Generation, basis: Text, conversation: opt(Id), ...driverFields }),
  verb('assignment.suspend', { ...track, expectedGeneration: Generation }),
  verb('assignment.cleanup', { ...track, resourceId: Id }),
  verb('assignment.confirm', { echo: Echo, resumeHandle: Text }),
  verb('assignment.revoke', { ...track, expectedGeneration: Generation, reason: Text }),
  verb('report', { ...track, report: Report }),
  verb('pending.open', { ...track, question: Question, replace: opt(S.Struct({ pendingId: PendingId, reason: Text })) }),
  verb('pending.resolve', { ...track, pendingId: PendingId, resolution: Text }),
  verb('return', { ...track, reportEventId: EventId, target: opt(Target), message: Text }),
  verb('accept', { ...track, returnId: ReturnId, judgment: Judgment, corrects: opt(EventId), scopeRevision: opt(Decision) }),
  verb('decision.record', { ...track, decision: Decision }),
  verb('drift.record', { ...track, drift: Drift }),
  verb('drift.status', { ...track, driftId: Id, status: DriftStatus, evidence: Text, note: opt(Text) }),
  verb('approval.grant', { ...track, approval: Approval }), verb('approval.revoke', { ...track, approvalId: Id, origin: Text, reason: Text }),
  verb('tell', { ...track, envelope: Envelope, mode: Delivery }),
  verb('mailbox.ack', { items: S.NonEmptyArray(Id) }),
  verb('mailbox.begin', { items: S.NonEmptyArray(Id) }),
  verb('mailbox.outcome', { batchId: Id, status: Admission, reason: opt(Text) }),
  verb('mailbox.retry', { batchId: Id, basis: Text }),
  verb('notice.emit', { notice: Notice }), verb('notice.ack', { noticeId: Id }),
])
export type Write = typeof Write.Type
export const Call = S.Union([
  S.Struct({ workspace: Text, command: Read }),
  S.Struct({ workspace: Text, opId: Id, command: Write }),
])
export type Call = typeof Call.Type
export const decode = <A extends S.ConstraintDecoder<unknown>>(s: A) =>
  S.decodeUnknownSync(s, { onExcessProperty: 'error' })
export const Response = S.Union([
  S.Struct({ state: S.Literal('read'), result: S.Json }),
  S.Struct({ state: S.Literal('committed'), opId: Id, result: S.Json }),
  S.Struct({ state: S.Literals(['rejected', 'unknown']), code: Text, reason: Text, opId: opt(Id) }),
])
export type Response = typeof Response.Type
export const FaultCode = S.Literals([
  'ABSOLUTE_WORKSPACE_REQUIRED', 'ALREADY_ACTIVE', 'ALREADY_INITIALIZED', 'ALREADY_RUNNING',
  'APPROVAL_EXISTS', 'ASSIGNMENT_CONFLICT', 'ASYNC_TRANSACTION', 'AUTH_FILE_REQUIRED',
  'BAD_PRESET', 'BAD_RESUME_HANDLE', 'BAD_SNAPSHOT', 'BATCH_CHANGED',
  'CLEANUP_REQUIRED', 'CLIENT_ERROR', 'COMMIT_UNKNOWN', 'CONFIG_CHANGED', 'CONNECT_FIRST',
  'CORRUPT_CONFIG', 'CORRUPT_DATABASE', 'CORRUPT_STATE', 'DECISION_EXISTS', 'DELIVERY_UNCERTAIN',
  'DISCONNECTED', 'DRIFT_EXISTS', 'DRIVER_OWNS_PRESENCE', 'ECHO_MISMATCH', 'EXPECTED_CONNECT_TAKEOVER_OR_RELEASE',
  'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED', 'FORBIDDEN', 'FOREIGN_SOCKET', 'HANDLE_IN_USE',
  'HOST_FAILURE', 'HOST_MISMATCH', 'IN_FLIGHT', 'INSECURE_KEY', 'INSECURE_OPERATOR_KEY',
  'INVALID_CREDENTIAL', 'INVALID_FIELDS', 'INVALID_GENERATION', 'INVALID_INVITATION',
  'INVALID_KEY', 'INVALID_OPERATOR_KEY', 'INVALID_PREDECESSOR', 'INVALID_SCHEMA', 'INVALID_SESSION',
  'ISSUER_REVOKED', 'JSON_REQUIRED', 'JUDGMENT_CONFLICT', 'KEY_ALREADY_USED', 'LAUNCH_MISMATCH',
  'LOCKED', 'MANAGED_BUSY', 'MANAGED_PUSH_ONLY', 'MANAGED_UNAVAILABLE', 'MISSING_GENERATION',
  'MODEL_UNAVAILABLE', 'NAME_TAKEN', 'NESTED_TRANSACTION', 'NO_ACTIVE_TRACK', 'NO_BATCH', 'NO_DRIFT',
  'NO_GRANT', 'NO_NOTICE', 'NO_RESIDUAL', 'NO_RESUMABLE_ASSIGNMENT', 'NO_RETURN', 'NO_ROUTE',
  'NO_SESSION_REFERENCE', 'NOT_ACTIVE', 'NOT_AUTHOR', 'NOT_DELIVERABLE', 'NOT_DIRECTORY',
  'NOT_IDLE', 'NOT_INITIALIZED', 'NOT_OPEN', 'NOT_READY', 'NOTICE_CONFLICT', 'OPERATION_CONFLICT',
  'OUT_OF_ORDER', 'PARTIAL_BATCH', 'PREPARE_CLEANUP_REQUIRED', 'PRESENCE_UNKNOWN', 'PRESET_CONFLICT',
  'PRESET_REQUIRED', 'PRIVATE_RUNTIME_REQUIRED', 'READ_ONLY', 'REPAIR_REQUIRED', 'REPORT_REQUIRED',
  'SCHEMA_MISMATCH', 'SELF_TRANSFER', 'SESSION_CHANGED', 'SESSION_MISMATCH', 'SOCKET_BUSY',
  'SOCKET_PATH_TOO_LONG', 'STALE_BATCH', 'STALE_BINDING', 'STALE_LEASE', 'STORAGE', 'STORAGE_MISMATCH',
  'TOO_LARGE', 'TOO_MANY_STREAMS', 'TRACK_EXISTS', 'UNBOUND', 'UNCONFIRMED', 'UNOWNED_HANDLE',
  'UNSAFE_DIRECTORY', 'UNSAFE_FILE', 'UNSAFE_JOURNAL', 'UNSAFE_MANAGED_CONFIG', 'UNSAFE_RUNTIME',
  'UNSAFE_SESSION_DIRECTORY', 'UNSETTLED', 'UNSUPPORTED_TOOL_SCHEMA', 'USER_REQUIRED',
  'VERTICAL_ONLY', 'WAITING_FOR_RESOLUTION_OR_ACK', 'WIRE_UNAVAILABLE', 'WIRE_VERSION',
  'WORKSPACE_MISMATCH', 'WORKSPACE_REQUIRED', 'WRONG_TARGET', 'WRONG_WORKSPACE',
])
export type FaultCode = typeof FaultCode.Type
export class Fault extends Data.TaggedError('Fault')<{ readonly code: FaultCode; readonly reason: string }> {
  override get message() { return this.reason }
}
export function fault(code: FaultCode, reason: string = code) {
  return new Fault({ code, reason })
}
export function requireThat(ok: unknown, code: FaultCode, reason?: string): asserts ok {
  if (!ok) throw fault(code, reason)
}
