// North@3581870 projects/anchor/architecture.md#wire — identity, replay and changes share the transaction.
import * as S from 'effect/Schema'
import { decode, fault, requireThat as check, type Call, type Read, type Write } from '../wire/schema.js'
import { authority, current, isActive, preferences, station, supervisor, type Actor, type Scope } from './authority.js'
import { acquire, confirm, heartbeat, invite, inviteBranch } from './assignment.js'
import { acknowledge, admitted, approvals, begin, blockers, nudge, pull, review, view } from './delivery.js'
import { start, starts, suspend, type Ready } from './managed.js'
import { govern, missingReport } from './governance.js'

const json = decode(S.Json)
export const anonymous = 'notice'
function lookup(s: Scope, id: string) {
  const prior = s.db.receipt(id)
  if (prior) check(prior.caller === s.caller, 'OPERATION_CONFLICT')
  return prior
}
export function query(s: Scope, c: Read): unknown {
  if (c.verb === 'endpoint') return { workspace: s.config.workspace, endpoint: s.endpoint, daemonId: s.daemonId }
  if (c.verb === 'operation.get') {
    const receipt = lookup(s, c.id)
    return receipt ? { committed: true, result: receipt.result,
      ...(!s.db.degraded && { followUp: s.db.get('followups', c.id) }) } : { committed: false }
  }
  const a = authority(s)
  if (c.verb === 'view') return view(s, a)
  check(a.role !== 'observer', 'READ_ONLY')
  switch (c.verb) {
    case 'workspace.get': return preferences(s)
    case 'session.get': {
      if (a.role === 'mate') check(a.contact.trackId === c.trackId, 'FORBIDDEN')
      const b = s.db.get('bindings', c.trackId)
      const profile = s.db.get('assignments', c.trackId)
      check(b && profile?.mode === 'managed' && profile.launchMode === 'interactive', 'NO_SESSION_REFERENCE')
      return { ...profile, ...(b.resumeHandle.startsWith('agy:') ? { conversationId: b.resumeHandle.slice(4) }
        : profile.host === 'pi' ? { sessionFile: b.resumeHandle } : { registrationRequired: true }) }
    }
    case 'identity': return isActive(a) ? { station: station(a), generation: a.contact.generation,
      workspace: s.config.workspace, daemonId: s.daemonId } : { role: a.role }
    case 'history':
      if (a.role === 'mate') check(c.trackId === a.contact.trackId, 'FORBIDDEN')
      return s.db.history(c.trackId)
    case 'approval.list':
      if (a.role === 'mate') check(c.trackId === a.contact.trackId, 'FORBIDDEN')
      return approvals(s, c.trackId, current(s.db, c.trackId).generation)
    case 'decision.list':
      if (a.role === 'mate') check(c.trackId === a.contact.trackId, 'FORBIDDEN')
      return s.db.all('decisions').filter(d => d.trackId === c.trackId)
    case 'drift.list':
      if (a.role === 'mate') check(c.trackId === a.contact.trackId, 'FORBIDDEN')
      return c.trackId ? s.db.all('drifts').filter(d => d.trackId === c.trackId) : s.db.all('drifts')
    case 'retire.preview': {
      supervisor(a)
      check(s.db.get('tracks', c.trackId), 'NO_ACTIVE_TRACK')
      const b = s.db.get('bindings', c.trackId)
      return { ...blockers(s, c.trackId), ...(b?.resourceId && { state: b.daemonId === s.daemonId ? b.state : 'unknown' }),
        cleanup: s.db.all('residuals').filter(r => r.trackId === c.trackId).map(({ resourceId, reason }) => ({ resourceId, reason })) }
    }
    case 'mailbox.review':
      check(isActive(a), 'FORBIDDEN')
      return review(s, a, c.batchId)
    case 'mailbox.pull':
      check(isActive(a), 'FORBIDDEN')
      if (a.role === 'mate' && a.contact.resourceId) {
        check(a.contact.terminal, 'MANAGED_PUSH_ONLY')
        const mail = pull(s, a)
        const ids = new Set(s.db.all('batches').filter(b => b.resourceId === a.contact.resourceId && b.status !== 'retry').flatMap(b => b.items))
        return { ...mail, queue: mail.queue.filter(i => ids.has(i.id)), steer: mail.steer.filter(i => ids.has(i.id)) }
      }
      return pull(s, a)
  }
}
function write(s: Scope, a: Actor, c: Write, ready?: Ready): unknown {
  const { db } = s
  if (starts(c)) return start(s, a, c, ready)
  switch (c.verb) {
    case 'branch.invite': return inviteBranch(s, a, c)
    case 'workspace.set': {
      check(a.role === 'operator', 'USER_REQUIRED')
      check(c.nudge || c.returns, 'INVALID_FIELDS')
      const old = db.get('baseline', 'root') ?? { generation: 0, keys: [] }
      const { verb: _, ...update } = c
      const prefs = { ...preferences(s), ...update }
      db.put('baseline', 'root', { ...old, preferences: prefs })
      return prefs
    }
    case 'session.set': {
      check(a.role === 'mate' && a.contact.trackId === c.trackId && a.host === 'agy' && a.contact.terminal, 'FORBIDDEN')
      const resumeHandle = `agy:${c.conversation}`
      check(a.contact.resumeHandle === `unregistered:${a.contact.resourceId}` || a.contact.resumeHandle === resumeHandle, 'SESSION_MISMATCH')
      check(!db.all('bindings').some(b => b.trackId !== c.trackId && b.resumeHandle === resumeHandle) &&
        !db.all('residuals').some(r => r.resumeHandle === resumeHandle), 'HANDLE_IN_USE')
      db.put('bindings', c.trackId, { ...a.contact, resumeHandle })
      return { trackId: c.trackId, conversationId: c.conversation }
    }
    case 'workspace.init': throw fault('ALREADY_INITIALIZED')
    case 'lease.acquire': return acquire(s, a, c)
    case 'lease.release':
      check(a.role === 'firstmate', 'FORBIDDEN')
      db.put('leases', 'root', { ...a.contact, released: true })
      return { released: true }
    case 'heartbeat': return heartbeat(s, a, c)
    case 'nudge.calibrate': case 'nudge.collect':
      check(a.role === 'firstmate', 'FORBIDDEN')
      return nudge(s, a.contact.generation, c.verb === 'nudge.calibrate')
    case 'assignment.attach': case 'assignment.handover': return invite(s, a, c)
    case 'assignment.confirm': return confirm(s, c)
    case 'assignment.suspend': supervisor(a); return suspend(s, c)
    case 'assignment.cleanup': {
      supervisor(a)
      check(db.get('residuals', c.resourceId)?.trackId === c.trackId, 'NO_RESIDUAL')
      return { resourceId: c.resourceId }
    }
    case 'tell': {
      check(a.role === 'firstmate', 'VERTICAL_ONLY')
      current(db, c.trackId)
      const id = s.id()
      db.put('mailbox', id, { _tag: 'Tell', trackId: c.trackId, mode: c.mode, envelope: c.envelope,
        id, at: s.now, senderGeneration: a.contact.generation })
      return s.mailbox.relay(c.trackId, id)
    }
    case 'mailbox.begin': {
      check(a.role === 'firstmate' && a.contact.state === 'idle', 'NOT_IDLE')
      const { batch } = begin(s, a, 'queue', c.items)
      return { batchId: batch.batchId, items: batch.items }
    }
    case 'mailbox.outcome':
      check(a.role === 'firstmate', 'FORBIDDEN')
      return admitted(s, a, c.batchId, c.status, c.reason)
    case 'mailbox.retry': {
      supervisor(a)
      const b = db.get('batches', c.batchId)
      check(b && b.status !== 'confirmed' && b.status !== 'retry', 'NO_BATCH')
      check(b.status !== 'sending' || b.daemonId !== s.daemonId || (b.station._tag === 'Firstmate' &&
        db.get('leases', 'root')?.generation !== b.generation), 'IN_FLIGHT')
      db.put('batches', b.batchId, { ...b, status: 'retry', reason: c.basis })
      return { station: b.station }
    }
    case 'mailbox.ack':
      check(isActive(a), 'FORBIDDEN')
      if (a.role === 'mate' && a.contact.resourceId) {
        const covered = db.all('batches').filter(b => b.station._tag === 'Mate' && b.station.trackId === a.contact.trackId)
        check(c.items.every(id => covered.some(b => b.items.includes(id))), 'NOT_DELIVERABLE')
      }
      return acknowledge(s, a, c.items)
    case 'notice.emit': {
      const { notice } = c
      check(notice.workspace === s.config.workspace, 'WRONG_WORKSPACE')
      const old = db.get('alerts', notice.noticeId)
      if (old) check(JSON.stringify(old.notice) === JSON.stringify(notice), 'NOTICE_CONFLICT')
      else db.put('alerts', notice.noticeId, { id: s.id(), notice, at: s.now, acknowledged: false,
        source: 'Notice', authority: 'Context-Only' })
      return { noticeId: notice.noticeId }
    }
    case 'notice.ack': {
      supervisor(a)
      const old = db.get('alerts', c.noticeId)
      check(old, 'NO_NOTICE')
      db.put('alerts', c.noticeId, { ...old, acknowledged: true })
      return { acknowledged: c.noticeId }
    }
    default: return govern(s, a, c)
  }
}
function plane(c: Write) {
  switch (c.verb) {
    case 'assignment.handover': return 'mode' in c ? 'main' : 'local'
    case 'workspace.set': case 'branch.invite': case 'session.set': case 'assignment.resume': case 'assignment.suspend': case 'assignment.cleanup':
    case 'mailbox.begin': case 'mailbox.outcome': case 'mailbox.retry':
    case 'assignment.attach': case 'lease.acquire': case 'lease.release':
    case 'heartbeat': case 'tell': case 'mailbox.ack': case 'nudge.calibrate': case 'nudge.collect':
    case 'notice.emit': case 'notice.ack': return 'local'
    default: return 'main'
  }
}
export function preflight(s: Scope, call: Extract<Call, { opId: string }>, intent: string) {
  check(!s.db.degraded, 'REPAIR_REQUIRED', s.db.degraded)
  const { command: c, opId } = call
  const admission = c.verb === 'notice.emit' || c.verb === 'assignment.confirm'
  const actor: Actor = admission ? { role: 'observer' } : authority(s)
  check(admission || actor.role !== 'observer', 'READ_ONLY')
  const prior = lookup(s, opId)
  if (prior) {
    check(prior.intent === intent, 'OPERATION_CONFLICT')
    if (c.verb === 'assignment.confirm') {
      const b = s.db.get('bindings', c.echo.trackId)
      check(b?.claim === s.caller && b.daemonId === s.daemonId, 'STALE_BINDING')
    }
  }
  return { actor, prior }
}
export function commit(s: Scope, call: Extract<Call, { opId: string }>, intent: string, reportFailure?: string, ready?: Ready) {
  const { command: c, opId } = call
  const { actor, prior } = preflight(s, call, intent)
  if (prior) return { result: prior.result, changed: false }
  const result = json(c.verb === 'report' && reportFailure
    ? missingReport(s, actor, c.trackId, reportFailure) : write(s, actor, c, ready))
  s.db.remember(opId, { caller: s.caller, intent, result }, plane(c))
  return { result, changed: c.verb !== 'nudge.collect' && c.verb !== 'nudge.calibrate' }
}
