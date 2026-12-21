// North@3581870 projects/anchor/architecture.md#wire — identity, replay and changes share the transaction.
import * as S from 'effect/Schema'
import { Fault, decode, requireThat as check, type Call, type Read, type Write } from '../wire/schema.js'
import { authority, current, isActive, station, supervisor, type Actor, type Scope } from './authority.js'
import { acquire, confirm, heartbeat, invite } from './assignment.js'
import { acknowledge, approvals, blockers, nudge, pull, view } from './delivery.js'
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
    return receipt ? { committed: true, result: receipt.result } : { committed: false }
  }
  const a = authority(s)
  if (c.verb === 'view') return view(s, a)
  check(a.role !== 'observer', 'READ_ONLY')
  switch (c.verb) {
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
    case 'retire.preview':
      current(s.db, c.trackId)
      supervisor(a)
      return blockers(s, c.trackId)
    case 'mailbox.pull':
      check(isActive(a), 'FORBIDDEN')
      return pull(s, a)
  }
}
function write(s: Scope, a: Actor, c: Write): unknown {
  const { db } = s
  switch (c.verb) {
    case 'workspace.init': throw new Fault('ALREADY_INITIALIZED')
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
    case 'assignment.dispatch': throw new Fault('MANAGED_UNAVAILABLE')
    case 'tell': {
      check(a.role === 'firstmate', 'VERTICAL_ONLY')
      current(db, c.trackId)
      const id = s.id()
      db.put('mailbox', id, { _tag: 'Tell', trackId: c.trackId, mode: c.mode, envelope: c.envelope,
        id, at: s.now, senderGeneration: a.contact.generation })
      return s.transport.relay(c.trackId, id)
    }
    case 'mailbox.ack':
      check(isActive(a), 'FORBIDDEN')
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
    case 'assignment.attach': case 'assignment.handover': case 'lease.acquire': case 'lease.release':
    case 'heartbeat': case 'tell': case 'mailbox.ack': case 'nudge.calibrate': case 'nudge.collect':
    case 'notice.emit': case 'notice.ack': return 'local'
    default: return 'main'
  }
}
export function commit(s: Scope, call: Extract<Call, { opId: string }>, intent: string, reportFailure?: string) {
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
    return { result: prior.result, changed: false }
  }
  const result = json(c.verb === 'report' && reportFailure
    ? missingReport(s, actor, c.trackId, reportFailure) : write(s, actor, c))
  s.db.remember(opId, { caller: s.caller, intent, result }, plane(c))
  return { result, changed: c.verb !== 'nudge.collect' && c.verb !== 'nudge.calibrate' }
}
