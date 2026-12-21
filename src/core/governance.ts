// North@3581870 projects/anchor/{logbook,lifecycle,message}.md — facts are distinct from transport receipts.
import { PendingId, ReturnId, requireThat as check, type Decision, type TrackId, type Write } from '../wire/schema.js'
import { current, owns, preferences, record, source, supervisor, type Actor, type Scope } from './authority.js'
import { detach } from './assignment.js'
import { waiting } from './delivery.js'
import { boundary } from './managed.js'
import type { Pending, Source, Track } from './model.js'

function decide(s: Scope, trackId: TrackId, by: Source, decision: typeof Decision.Type) {
  check(!s.db.get('decisions', decision.decisionId), 'DECISION_EXISTS')
  if (decision.supersedes) {
    const old = s.db.get('decisions', decision.supersedes)
    check(old && old.trackId === trackId && !old.supersededBy, 'INVALID_PREDECESSOR')
    s.db.put('decisions', decision.supersedes, { ...old, supersededBy: decision.decisionId })
  }
  s.db.put('decisions', decision.decisionId, { trackId, decision })
  return record(s, trackId, by, { _tag: 'Decided', decision })
}
function open(s: Scope, trackId: TrackId, by: Source, question: Pending['question'],
  replace?: { pendingId: typeof PendingId.Type; reason: string }) {
  const pendingId = PendingId.make(s.id())
  if (replace) {
    const old = s.db.get('pendings', replace.pendingId)
    check(old?._tag === 'Open' && !old.mechanism && old.trackId === trackId, 'NOT_OPEN')
    const version = record(s, trackId, by, { _tag: 'PendingSuperseded', ...replace, replacement: pendingId })
    s.db.put('pendings', old.pendingId, { ...old, _tag: 'Superseded', version, at: s.now, reason: replace.reason, replacement: pendingId })
  }
  const version = record(s, trackId, by, { _tag: 'PendingOpened', pendingId, question })
  s.db.put('pendings', pendingId, { _tag: 'Open', pendingId, trackId, version, at: s.now, question, mechanism: by._tag === 'Mechanism' })
  return { pendingId, eventId: version }
}
function resolve(s: Scope, p: Extract<Pending, { _tag: 'Open' }>, by: Source, resolution: string) {
  const version = record(s, p.trackId, by, { _tag: 'PendingResolved', pendingId: p.pendingId, resolution })
  s.db.put('pendings', p.pendingId, { ...p, _tag: 'Resolved', at: s.now, version, resolution,
    by: by._tag === 'Operator' ? 'user' : by._tag === 'Mechanism' ? 'self' : 'firstmate' })
  return { eventId: version }
}
export function missingReport(s: Scope, a: Actor, trackId: TrackId, reason: string) {
  owns(a, trackId)
  const old = s.db.all('pendings').find(p => p.trackId === trackId && p.mechanism && p._tag === 'Open')
  const pendingId = old?.pendingId ?? open(s, trackId, { _tag: 'Mechanism', trigger: reason },
    { kind: 'blocked', target: 'firstmate', message: 'Latest report required before return', evidence: reason }).pendingId
  return { status: 'blocked', code: 'REPORT_REQUIRED', pendingId, reason }
}
function submit(s: Scope, a: Actor, t: Track, c: Extract<Write, { verb: 'return' }>) {
  const { trackId } = t
  owns(a, trackId)
  const report = s.db.get('progress', trackId)
  if (!report || report.used || report.version !== c.reportEventId || report.generation !== t.generation)
    return missingReport(s, a, trackId, 'Missing, stale or consumed report')
  check(!waiting(s, trackId).length, 'WAITING_FOR_RESOLUTION_OR_ACK')
  const returnId = ReturnId.make(s.id())
  const fields = { returnId, target: c.target ?? preferences(s).returns, reportEventId: c.reportEventId, message: c.message }
  const version = record(s, trackId, source(a), { _tag: 'Returned', ...fields })
  s.db.put('submissions', returnId, { _tag: 'Submitted', ...fields, trackId, version, at: s.now })
  s.db.put('progress', trackId, { ...report, used: true })
  s.db.put('tracks', trackId, { ...t, lastReturn: returnId })
  return { returnId, eventId: version, target: fields.target }
}
function judge(s: Scope, a: Actor, t: Track, c: Extract<Write, { verb: 'accept' }>) {
  supervisor(a)
  const { trackId, returnId, judgment, corrects } = c
  const r = s.db.get('submissions', returnId)
  check(r && r.trackId === trackId, 'NO_RETURN')
  check(r._tag === 'Settled' ? corrects === r.version : !corrects, 'JUDGMENT_CONFLICT')
  const by = source(a)
  const version = record(s, trackId, by, { _tag: 'Judged', returnId, judgment, ...(corrects && { corrects }) })
  s.db.put('submissions', returnId, { ...r, _tag: 'Settled', version, judgment, at: s.now })
  if (c.scopeRevision) decide(s, trackId, by, c.scopeRevision)
  if (judgment.outcome === 'accepted') boundary(s, trackId, version)
  else if (corrects) {
    const live = s.db.get('bindings', trackId)
    if (live?.rotate === corrects) {
      const { rotate: _, ...binding } = live
      s.db.put('bindings', trackId, binding)
    }
  }
  if (t.lifetime === 'one_shot' && !s.db.all('submissions').some(v => v.trackId === trackId && v._tag === 'Submitted')) {
    const last = t.lastReturn && s.db.get('submissions', t.lastReturn)
    const done = last && last._tag === 'Settled' && last.judgment.outcome === 'accepted'
    const status = done ? 'done' : 'active'
    if (status !== t.status) {
      s.db.put('tracks', trackId, { ...t, status })
      record(s, trackId, { _tag: 'Mechanism', trigger: version }, { _tag: 'StatusChanged', status, reason: 'Latest judgment' })
    }
  }
  return { eventId: version, outcome: judgment.outcome }
}

type Command = Exclude<Extract<Write, { trackId: TrackId }>, { verb: 'tell' | 'session.set' | 'branch.invite' | 'assignment.refresh' | 'assignment.dispatch' | 'assignment.attach' |
  'assignment.handover' | 'assignment.resume' | 'assignment.suspend' | 'assignment.cleanup' }>
export function govern(s: Scope, a: Actor, c: Command) {
  const { db } = s
  const { trackId } = c
  if (a.role === 'mate') owns(a, trackId)
  const by = source(a)
  if (c.verb === 'track.open') {
    supervisor(a)
    check(!db.get('tracks', trackId), 'TRACK_EXISTS')
    // An unconfirmed discussion invitation is not a durable reservation on a Track name.
    if (db.get('offers', trackId)?.branch) db.remove('offers', trackId)
    const track = { trackId, title: c.title, status: c.status, lifetime: c.lifetime, retired: false, generation: 0 }
    db.put('tracks', trackId, track)
    return { eventId: record(s, trackId, by, { _tag: 'TrackOpened', track }) }
  }
  const t = current(db, trackId)
  switch (c.verb) {
    case 'track.status':
      supervisor(a)
      db.put('tracks', trackId, { ...t, status: c.status })
      return { eventId: record(s, trackId, by, { _tag: 'StatusChanged', status: c.status, reason: c.reason }) }
    case 'track.lifetime':
      supervisor(a)
      db.put('tracks', trackId, { ...t, lifetime: c.lifetime })
      return { eventId: record(s, trackId, by, { _tag: 'LifetimeChanged', lifetime: c.lifetime, reason: c.reason }) }
    case 'phase.close': {
      owns(a, trackId)
      check(!waiting(s, trackId).length, 'WAITING_FOR_RESOLUTION_OR_ACK')
      const { summary, review, evidence, cleanup } = c
      db.put('tracks', trackId, { ...t, status: 'active' })
      const eventId = record(s, trackId, by, { _tag: 'PhaseClosed', summary, review, evidence, cleanup })
      boundary(s, trackId, eventId)
      return { eventId }
    }
    case 'track.retire': case 'assignment.revoke': return detach(s, a, t, c)
    case 'report': {
      owns(a, trackId)
      const version = record(s, trackId, by, { _tag: 'Reported', report: c.report })
      db.put('progress', trackId, { trackId, version, generation: t.generation, report: c.report, at: s.now, used: false })
      for (const p of db.all('pendings')) if (p.trackId === trackId && p.mechanism && p._tag === 'Open')
        resolve(s, p, { _tag: 'Mechanism', trigger: version }, 'Report recorded')
      return { eventId: version }
    }
    case 'pending.open':
      owns(a, trackId)
      return open(s, trackId, by, c.question, c.replace)
    case 'pending.resolve': {
      const p = db.get('pendings', c.pendingId)
      check(p?._tag === 'Open' && p.trackId === trackId, 'NOT_OPEN')
      check(a.role === 'operator' || (a.role === 'firstmate' && p.question.target === 'firstmate'), 'WRONG_TARGET')
      return resolve(s, p, by, c.resolution)
    }
    case 'return': return submit(s, a, t, c)
    case 'accept': return judge(s, a, t, c)
    case 'decision.record': return { eventId: decide(s, trackId, by, c.decision) }
    case 'drift.record': {
      check(!db.get('drifts', c.drift.driftId), 'DRIFT_EXISTS')
      const version = record(s, trackId, by, { _tag: 'DriftRecorded', drift: c.drift })
      db.put('drifts', c.drift.driftId, { trackId, version, at: s.now, drift: c.drift, status: 'open' })
      return { eventId: version, driftId: c.drift.driftId }
    }
    case 'drift.status': {
      const old = db.get('drifts', c.driftId)
      check(old && old.trackId === trackId, 'NO_DRIFT')
      const version = record(s, trackId, by, { _tag: 'DriftStatusChanged', driftId: c.driftId, status: c.status,
        evidence: c.evidence, ...(c.note && { note: c.note }) })
      db.put('drifts', c.driftId, { ...old, version, at: s.now, status: c.status, ...(c.note && { note: c.note }) })
      return { eventId: version, driftId: c.driftId, status: c.status }
    }
    case 'approval.grant': {
      check(a.role === 'operator', 'USER_REQUIRED')
      const approval = c.approval
      check(!approval.onlyGeneration || approval.onlyGeneration === t.generation, 'STALE_BINDING')
      check(!db.get('approvals', approval.approvalId), 'APPROVAL_EXISTS')
      db.put('approvals', approval.approvalId, { trackId, approval })
      return { eventId: record(s, trackId, by, { _tag: 'Granted', approval }) }
    }
    case 'approval.revoke': {
      check(a.role === 'operator', 'USER_REQUIRED')
      const { approvalId, reason, origin } = c
      const grant = db.get('approvals', approvalId)
      check(grant && grant.trackId === trackId && !grant.revoked, 'NO_GRANT')
      db.put('approvals', approvalId, { ...grant, revoked: { reason, origin } })
      return { eventId: record(s, trackId, by, { _tag: 'Withdrawn', approvalId, reason, origin }) }
    }
  }
}
