// North@3581870 projects/anchor/lifecycle.md#dispatch. No host calls at the commit point.
import { decode, Fingerprint, requireThat as check, Text, type TrackId, type Write } from '../wire/schema.js'
import { current, record, source, type Actor, type Scope } from './authority.js'
import { approvals } from './delivery.js'
import type { Assignment, Row, Source } from './model.js'
import type { Launch, Profile, Session } from './transport.js'

const parseFingerprint = decode(Fingerprint)
const parseText = decode(Text)
export type Start = Extract<Write, { verb: 'assignment.dispatch' | 'assignment.resume' | 'assignment.refresh' } | { mode: 'managed' }>
export function starts(c: Write): c is Start {
  return c.verb === 'assignment.refresh' || c.verb === 'assignment.dispatch' || c.verb === 'assignment.resume' || (c.verb === 'assignment.handover' && 'mode' in c)
}
export function plan(s: Scope, c: Start): Partial<Profile> {
  const t = current(s.db, c.trackId)
  const existing = s.db.get('assignments', t.trackId)
  check(!s.db.all('residuals').some(r => r.trackId === t.trackId && r.terminal), 'CLEANUP_REQUIRED')
  check(t.generation === (c.expectedGeneration ?? 0), 'STALE_BINDING')
  if (c.verb === 'assignment.refresh') {
    const b = s.db.get('bindings', c.trackId)
    check(existing?.mode === 'managed' && b?.terminal && b.claim === s.caller && b.daemonId === s.daemonId, 'FORBIDDEN')
    const { mode: _, trackId: __, generation: ___, ...profile } = existing
    return profile
  }
  if (c.verb === 'assignment.resume') {
    const previous = s.db.get('bindings', t.trackId)
    check(existing?.mode === 'managed' && previous && previous.generation === t.generation, 'NO_RESUMABLE_ASSIGNMENT')
    check(previous.daemonId !== s.daemonId || previous.suspended, 'ALREADY_RUNNING')
    check(!s.db.all('residuals').some(r => r.resumeHandle === previous.resumeHandle), 'CLEANUP_REQUIRED')
    const { mode: _, trackId: __, generation: ___, ...profile } = existing
    check((!c.launchMode || c.launchMode === (profile.launchMode ?? 'headless')) && (!c.effort || c.effort === profile.effort), 'PRESET_CONFLICT')
    check(!c.conversation || previous.resumeHandle === `agy:${c.conversation}`, 'SESSION_MISMATCH')
    return profile
  }
  check(c.verb === 'assignment.dispatch' ? !existing : !!existing, 'ASSIGNMENT_CONFLICT')
  if (c.conversation) {
    const handle = `agy:${c.conversation}`
    check(!s.db.all('bindings').some(b => b.resumeHandle === handle) &&
      !s.db.all('residuals').some(r => r.resumeHandle === handle), 'HANDLE_IN_USE')
  }
  const { model, host, thinking, preset, launchMode, effort } = c
  return { ...(launchMode && { launchMode }), ...(effort && { effort }), ...(model && { model }), ...(host && { host }), ...(preset && { preset }), ...(thinking && { thinking }) }
}
export function launch(s: Scope, c: Start, profile: Profile): Launch {
  const base = { resourceId: s.id(), workspace: s.config.workspace, trackId: c.trackId, generation: c.expectedGeneration ?? 0,
    daemonId: s.daemonId, profile, title: current(s.db, c.trackId).title, ...('conversation' in c && { conversation: c.conversation }) }
  if (c.verb === 'assignment.resume') {
    const b = s.db.get('bindings', c.trackId)
    check(b, 'NO_RESUMABLE_ASSIGNMENT')
    return { ...base, kind: 'resume', resumeHandle: b.resumeHandle, ...(b.terminal && !b.suspended && { previousTerminal: b.terminal }) }
  }
  return { ...base, generation: base.generation + 1, kind: 'new' }
}
export type Ready = { intent: Launch; evidence: Session['evidence'] }
export function install(s: Scope, c: Start, by: Source, { intent, evidence: e }: Ready) {
  const { db } = s
  const { trackId } = c
  const t = current(db, trackId)
  const previous = db.get('bindings', trackId)
  const request = plan(s, c)
  const { generation, profile, resourceId } = intent
  const same = (p: Partial<Profile>, q: Partial<Profile>) => Object.entries(p).every(([k, v]) => q[k as keyof Profile] === v)
  check((c.verb === 'assignment.resume') === (intent.kind === 'resume') &&
    intent.workspace === s.config.workspace && intent.daemonId === s.daemonId && intent.trackId === trackId &&
    e.kind === intent.kind && e.workspace === intent.workspace && e.daemonId === intent.daemonId && e.trackId === trackId &&
    e.generation === generation && e.resourceId === resourceId && same(request, profile) && same(profile, e.profile) &&
    same(e.profile, profile) && (intent.kind === 'resume' ? same(profile, request) && previous?.resumeHandle === e.resumeHandle &&
      e.resumeHandle === intent.resumeHandle && generation === t.generation :
      generation === t.generation + 1 && previous?.resumeHandle !== e.resumeHandle), 'LAUNCH_MISMATCH')
  const claim = parseFingerprint(e.claim)
  const resumeHandle = parseText(e.resumeHandle)
  check(claim !== s.operator && !db.get('keys', claim), 'KEY_ALREADY_USED')
  check(!db.all('bindings').some(b => b.trackId !== trackId && b.resourceId && b.resumeHandle === resumeHandle), 'HANDLE_IN_USE')
  db.put('keys', claim, { _tag: 'Managed', trackId })
  const binding: Row<'bindings'> = { trackId, daemonId: s.daemonId, claim, generation, lastSeen: s.now, seq: 0,
    state: 'idle', resumeHandle, resourceId, ...(e.terminal && { terminal: e.terminal }), ...(intent.kind === 'resume' && previous?.rotate && { rotate: previous.rotate }),
    ...(previous && (intent.kind === 'new' ? { resumeFrom: previous.resumeHandle }
      : previous.resumeFrom && { resumeFrom: previous.resumeFrom })) }
  db.put('bindings', trackId, binding)
  const assignment: Assignment = { ...profile, trackId, generation, mode: 'managed' }
  if (c.verb === 'assignment.resume') return { assignment, resumed: true }
  db.put('tracks', trackId, { ...t, generation })
  db.put('assignments', trackId, assignment)
  db.remove('offers', trackId)
  const eventId = record(s, trackId, by, c.verb === 'assignment.dispatch' ? { _tag: 'Dispatched', assignment }
    : { _tag: 'HandedOver', assignment, basis: c.verb === 'assignment.refresh' ? 'Self-requested fresh context' : c.takeoverBasis })
  const briefId = s.id()
  const approvalIds = approvals(s, trackId, generation).filter(g => g.status === 'check-scope').map(g => g.approval.approvalId)
  db.put('mailbox', briefId, { _tag: 'Brief', id: briefId, at: s.now, mode: 'queue', trackId, generation, title: t.title, approvalIds })
  return { assignment, eventId, briefId }
}
export function start(s: Scope, a: Actor, c: Start, ready?: Ready) {
  check(c.verb === 'assignment.refresh' ? a.role === 'mate' : a.role === 'firstmate' || a.role === 'operator', 'FORBIDDEN')
  check(ready, 'MANAGED_UNAVAILABLE')
  return install(s, c, source(a), ready)
}
export function boundary(s: Scope, id: TrackId, reason: string) {
  const b = s.db.get('bindings', id)
  if (b?.resourceId) s.db.put('bindings', id, { ...b, rotate: reason })
}
export function unregistered(b: Row<'bindings'>) {
  return !!b.terminal && b.resumeHandle === `unregistered:${b.resourceId}`
}
export function suspend(s: Scope, c: Extract<Write, { verb: 'assignment.suspend' }>) {
  const b = s.db.get('bindings', c.trackId)
  check(b?.resourceId && b.daemonId === s.daemonId && !b.suspended && b.generation === c.expectedGeneration, 'STALE_BINDING')
  check(!unregistered(b), 'NO_SESSION_REFERENCE', 'Register the live AGY conversation before suspending it.')
  s.db.put('bindings', c.trackId, { ...b, suspended: true, state: 'unknown', lastSeen: s.now })
  return { suspended: true }
}
