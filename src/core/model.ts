// North@3581870 projects/anchor/{lifecycle,logbook}.md — authoritative state, independent local plane.
import * as S from 'effect/Schema'
import {
  Approval, Decision, Delivery, Drift, DriftStatus, Echo, EventId, Fingerprint, Generation, Id, Judgment, Letter,
  Lifetime, Nat, Notice, Nudge, PendingId, Question, Remaining, Report, ReturnId, Review,
  Station, Status, Target, Text, TrackId, host, driverFields,
} from '../wire/schema.js'

const { TaggedStruct: tag, optionalKey: opt } = S
export const Config = S.Struct({ workspace: Id, name: Id, nudge: Nudge, returns: Target, initId: Id, intent: Fingerprint })
export type Config = typeof Config.Type
const track = { trackId: TrackId }
const meta = { version: EventId, at: Nat }
const Track = S.Struct({ ...track, title: Text, lifetime: Lifetime, status: Status, generation: Nat,
  retired: S.Boolean, lastReturn: opt(ReturnId) })
export type Track = typeof Track.Type
const assignment = { ...track, ...host, generation: Generation }
const Assignment = S.Union([S.Struct({ ...assignment, mode: S.Literal('companion') }),
  S.Struct({ ...assignment, ...driverFields, mode: S.Literal('managed') })])
export type Assignment = typeof Assignment.Type
const Progress = S.Struct({ ...track, ...meta, generation: Generation, report: Report, used: S.Boolean })
const pending = { ...track, ...meta, pendingId: PendingId, question: Question, mechanism: S.Boolean }
const Pending = S.Union([
  tag('Open', pending), tag('Resolved', { ...pending, resolution: Text, by: S.Literals(['user', 'firstmate', 'self']) }),
  tag('Superseded', { ...pending, reason: Text, replacement: PendingId }),
])
export type Pending = typeof Pending.Type
const submission = { ...track, ...meta, returnId: ReturnId, reportEventId: EventId, target: Target, message: Text }
const Submission = S.Union([tag('Submitted', submission), tag('Settled', { ...submission, judgment: Judgment })])
export type Submission = typeof Submission.Type
const Choice = S.Struct({ ...track, decision: Decision, supersededBy: opt(Id) })
const DriftEntry = S.Struct({ ...track, ...meta, drift: Drift, status: DriftStatus, note: opt(Text) })
const Grant = S.Struct({ ...track, approval: Approval, revoked: opt(S.Struct({ reason: Text, origin: Text })) })
export const ledger = { tracks: Track, assignments: Assignment, progress: Progress, pendings: Pending,
  submissions: Submission, decisions: Choice, drifts: DriftEntry, approvals: Grant }

const Fact = S.Union([
  tag('TrackOpened', { track: Track }), tag('StatusChanged', { status: Status, reason: Text }),
  tag('LifetimeChanged', { lifetime: Lifetime, reason: Text }),
  tag('Attached', { assignment: Assignment }), tag('Dispatched', { assignment: Assignment }),
  tag('HandedOver', { assignment: Assignment, basis: Text }),
  tag('Revoked', { generation: Generation, reason: Text }), tag('Reported', { report: Report }),
  tag('PendingOpened', { pendingId: PendingId, question: Question }),
  tag('PendingResolved', { pendingId: PendingId, resolution: Text }),
  tag('PendingSuperseded', { pendingId: PendingId, replacement: PendingId, reason: Text }),
  tag('Returned', { returnId: ReturnId, reportEventId: EventId, target: Target, message: Text }),
  tag('Judged', { returnId: ReturnId, judgment: Judgment, corrects: opt(EventId) }),
  tag('Decided', { decision: Decision }), tag('DriftRecorded', { drift: Drift }),
  tag('DriftStatusChanged', { driftId: Id, status: DriftStatus, evidence: Text, note: opt(Text) }),
  tag('Granted', { approval: Approval }),
  tag('Withdrawn', { approvalId: Id, reason: Text, origin: Text }),
  tag('PhaseClosed', { summary: Text, review: Review, evidence: Text, cleanup: Text }),
  tag('Retired', { reason: Text, review: Review, remaining: Remaining }),
])
export type Fact = typeof Fact.Type
export const Source = S.Union([tag('Operator', {}), tag('Mechanism', { trigger: Text }),
  tag('Binding', { station: Station, host: Id, generation: Generation })])
export type Source = typeof Source.Type
export const Audit = S.Struct({ ...track, id: EventId, version: S.Literal('1.0.0'), at: Nat, source: Source, fact: Fact })
export type Audit = typeof Audit.Type

const Offer = S.Struct({ ...host, echo: Echo, claim: Fingerprint, generation: Nat, issuer: Fingerprint, basis: opt(Text), branch: opt(S.Struct({ title: Text, session: Id })) })
export type Offer = typeof Offer.Type
const Key = S.Union([tag('Observer', {}), tag('Lease', {}), tag('Invitation', { ...track, offerId: Id, branchSession: opt(Id) }),
  tag('Companion', { ...track, branchSession: opt(Id) }), tag('Managed', track)])
const contact = { daemonId: Id, claim: Fingerprint, generation: Generation, lastSeen: Nat, seq: Nat,
  state: S.Literals(['unknown', 'idle', 'busy', 'blocked']) }
const Lease = S.Struct({ ...contact, holder: Id, host: Id, session: Text, released: S.Boolean })
const Binding = S.Struct({ ...contact, ...track, resumeHandle: Text, resumeFrom: opt(Text), terminal: opt(Text),
  resourceId: opt(Id), rotate: opt(Text), suspended: opt(S.Boolean) })
export type Contact = typeof Binding.Type | typeof Lease.Type
const Alert = S.Struct({ id: Id, notice: Notice, source: S.Literal('Notice'), authority: S.Literal('Context-Only'), at: Nat, acknowledged: S.Boolean })
const Baseline = S.Struct({ generation: Nat, keys: S.Array(Id), preferences: opt(S.Struct({ nudge: Nudge, returns: Target })) })
const Confirmation = S.Struct({ station: Station, generation: Generation, at: Nat })
const Batch = S.Struct({ ...Confirmation.fields, batchId: Id, daemonId: Id, resourceId: opt(Id), mode: Delivery, items: S.NonEmptyArray(Id),
  status: S.Literals(['sending', 'accepted', 'rejected', 'unknown', 'confirmed', 'retry']), reason: opt(Text) })
const Resource = S.Struct({ ...track, generation: Generation, daemonId: Id, resourceId: Id, resumeHandle: Text, reason: Text, terminal: opt(Text) })
const FollowUp = S.Struct({ opId: Id, ...track, generation: Generation, status: S.Literals(['pending', 'ready', 'repair']),
  reason: opt(Text), resourceId: opt(Id), batchId: opt(Id) })
export const local = { batches: Batch, residuals: Resource, followups: FollowUp,
  offers: Offer, keys: Key, leases: Lease, bindings: Binding, mailbox: Letter, alerts: Alert,
  baseline: Baseline, confirmations: Confirmation }
export const tables = { ...ledger, ...local }
export type Table = keyof typeof tables
export type Row<K extends Table> = (typeof tables)[K]['Type']
export const Receipt = S.Struct({ caller: S.Union([Fingerprint, S.Literal('notice')]), intent: Fingerprint, result: S.Json })
export type Receipt = typeof Receipt.Type

/** All access is scoped to one workspace and one synchronous order point. */
export interface Store {
  readonly degraded: string | undefined
  get<K extends Table>(table: K, key: string): Row<K> | undefined
  all<K extends Table>(table: K): readonly Row<K>[]
  put<K extends Table>(table: K, key: string, value: Row<K>): void
  remove(table: Table, key: string): void
  append(event: Audit): void
  history(track?: TrackId): readonly Audit[]
  receipt(id: string): Receipt | undefined
  remember(id: string, receipt: Receipt, plane: 'local' | 'main'): void
}
