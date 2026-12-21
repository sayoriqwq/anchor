// North@3581870 projects/anchor/lifecycle.md#attach — an offer does not change the assignment.
import { requireThat as check, type Write } from '../wire/schema.js'
import { activeLease, current, isActive, record, source, station, supervisor, type Actor, type Scope } from './authority.js'
import { approvals, blockers, nudge } from './delivery.js'
import type { Assignment, Offer, Row, Track } from './model.js'

function reserve(s: Scope, claim: string, key: Row<'keys'>) {
  check(claim !== s.operator && !s.db.get('keys', claim), 'KEY_ALREADY_USED')
  s.db.put('keys', claim, key)
}
function initial(s: Scope, claim: string, generation: number) {
  return { daemonId: s.daemonId, claim, generation, lastSeen: s.now, seq: 0, state: 'unknown' as const }
}
export function acquire(s: Scope, a: Actor, c: Extract<Write, { verb: 'lease.acquire' }>) {
  check(a.role === 'operator', 'FORBIDDEN')
  const old = s.db.get('leases', 'root')
  if (old && !old.released && c.takeover === undefined) {
    reserve(s, c.claim, { _tag: 'Observer' })
    return { role: 'observer', generation: old.generation }
  }
  if (c.takeover !== undefined) check(old && !old.released && c.takeover === old.generation, 'STALE_LEASE')
  reserve(s, c.claim, { _tag: 'Lease' })
  const generation = (old?.generation ?? 0) + 1
  s.db.put('leases', 'root', { ...initial(s, c.claim, generation), holder: c.holder, host: c.host, session: c.session, released: false })
  nudge(s, generation, true)
  return { role: 'firstmate', generation }
}
export function heartbeat(s: Scope, a: Actor, c: Extract<Write, { verb: 'heartbeat' }>) {
  check(isActive(a), 'FORBIDDEN')
  check(a.role !== 'mate' || !a.contact.resourceId, 'DRIVER_OWNS_PRESENCE')
  check(c.seq > a.contact.seq, 'OUT_OF_ORDER')
  const update = { lastSeen: s.now, seq: c.seq, state: c.state }
  if (a.role === 'mate') s.db.put('bindings', a.contact.trackId, { ...a.contact, ...update })
  else s.db.put('leases', 'root', { ...a.contact, ...update })
  return { station: station(a), seq: c.seq }
}
export function invite(s: Scope, a: Actor, c: Extract<Write, { verb: 'assignment.attach' | 'assignment.handover'; claim: string }>) {
  supervisor(a)
  const t = current(s.db, c.trackId)
  const existing = s.db.get('assignments', t.trackId)
  check(!s.db.all('residuals').some(r => r.trackId === t.trackId && r.terminal), 'CLEANUP_REQUIRED')
  check(t.generation === c.expectedGeneration, 'STALE_BINDING')
  check(c.verb === 'assignment.attach' ? !existing : !!existing, 'ASSIGNMENT_CONFLICT')
  const echo = { daemonId: s.daemonId, workspace: s.config.workspace, endpoint: s.endpoint, trackId: t.trackId, offerId: s.id() }
  reserve(s, c.claim, { _tag: 'Invitation', trackId: t.trackId, offerId: echo.offerId })
  const { claim, host, model, preset, thinking } = c
  const offer: Offer = { claim, host, model, echo, generation: t.generation, issuer: s.caller,
    ...(c.verb === 'assignment.handover' && { basis: c.takeoverBasis }), ...(preset && { preset }), ...(thinking && { thinking }) }
  s.db.put('offers', t.trackId, offer)
  return { status: 'awaiting-confirmation', echo }
}
// An explicit operator invitation reserves no Track. The actual branch session confirms using its own key.
export function inviteBranch(s: Scope, a: Actor, c: Extract<Write, { verb: 'branch.invite' }>) {
  check(a.role === 'operator', 'USER_REQUIRED')
  const { trackId, claim, title, session, model } = c
  check(!s.db.get('tracks', trackId), 'TRACK_EXISTS')
  check(!s.db.all('keys').some(k => k._tag === 'Companion' && k.branchSession === session), 'STALE_BINDING')
  // Only an unconfirmed invitation for this exact session may move. Never recycle a bound credential.
  const key = s.db.get('keys', claim)
  if (key?._tag === 'Invitation') {
    const old = s.db.get('offers', key.trackId)
    const own = old?.claim === claim && old.echo.offerId === key.offerId
    check((own ? old.branch?.session : key.branchSession) === session, 'KEY_ALREADY_USED')
    if (own) {
      if (key.trackId === trackId && old.echo.daemonId === s.daemonId && old.model === model && old.branch?.title === title)
        return { echo: old.echo }
      s.db.remove('offers', key.trackId)
    }
  } else check(!key && claim !== s.operator, 'KEY_ALREADY_USED')
  const echo = { daemonId: s.daemonId, workspace: s.config.workspace, endpoint: s.endpoint, trackId, offerId: s.id() }
  s.db.put('keys', claim, { _tag: 'Invitation', trackId, offerId: echo.offerId, branchSession: session })
  s.db.put('offers', trackId, { host: 'pi', model, echo, claim, generation: 0, issuer: s.caller, branch: { title, session } })
  return { echo }
}
export function confirm(s: Scope, c: Extract<Write, { verb: 'assignment.confirm' }>) {
  const { db } = s
  const { trackId, offerId, daemonId, endpoint, workspace } = c.echo
  check(!db.all('residuals').some(r => r.trackId === trackId && r.terminal), 'CLEANUP_REQUIRED')
  const o = db.get('offers', trackId)
  const key = db.get('keys', s.caller)
  check(key?._tag === 'Invitation' && key.offerId === offerId && o && o.claim === s.caller && o.echo.offerId === offerId,
    'INVALID_INVITATION')
  if (o.branch) {
    check(!db.all('keys').some(k => k._tag === 'Companion' && k.branchSession === o.branch?.session), 'STALE_BINDING')
    check(o.issuer === s.operator && c.resumeHandle === `pi:${o.branch.session}` && !db.get('tracks', trackId), 'SESSION_MISMATCH')
    const track = { trackId, title: o.branch.title, status: 'parked', lifetime: 'one_shot', generation: 0, retired: false } as const
    db.put('tracks', trackId, track)
    record(s, trackId, { _tag: 'Operator' }, { _tag: 'TrackOpened', track })
  }
  const t = current(db, trackId)
  check(o.generation === t.generation && o.echo.daemonId === daemonId && daemonId === s.daemonId &&
    endpoint === s.endpoint && workspace === s.config.workspace, 'ECHO_MISMATCH')
  const lease = db.get('leases', 'root')
  check(o.issuer === s.operator || (activeLease(s, lease) && lease.claim === o.issuer), 'ISSUER_REVOKED')
  const old = db.get('bindings', trackId)
  const generation = t.generation + 1
  const assignment: Assignment = { mode: 'companion', generation, trackId, host: o.host, model: o.model,
    ...(o.thinking && { thinking: o.thinking }), ...(o.preset && { preset: o.preset }) }
  const from = { _tag: 'Binding', station: { _tag: 'Mate', trackId }, generation, host: o.host } as const
  const eventId = record(s, trackId, from, o.basis ? { _tag: 'HandedOver', assignment, basis: o.basis } : { _tag: 'Attached', assignment })
  db.put('tracks', trackId, { ...t, generation })
  db.put('assignments', trackId, assignment)
  db.put('keys', s.caller, { _tag: 'Companion', trackId, ...(o.branch && { branchSession: o.branch.session }) })
  s.companion.bind({ ...initial(s, s.caller, generation), trackId, resumeHandle: c.resumeHandle,
    ...(old && { resumeFrom: old.resumeHandle }) })
  db.remove('offers', trackId)
  const id = s.id()
  const approvalIds = approvals(s, trackId, generation).filter(g => g.status === 'check-scope').map(g => g.approval.approvalId)
  db.put('mailbox', id, { _tag: 'Brief', id, at: s.now, mode: 'queue', trackId, generation, title: t.title, approvalIds })
  return { eventId, assignment, station: from.station }
}
export function detach(s: Scope, a: Actor, t: Track, c: Extract<Write, { verb: 'assignment.revoke' | 'track.retire' }>) {
  supervisor(a)
  const { trackId, generation } = t
  const b = blockers(s, trackId)
  check(!b.pendingIds.length && !b.returnIds.length, 'UNSETTLED')
  if (c.verb === 'assignment.revoke') {
    check(generation === c.expectedGeneration && s.db.get('assignments', trackId), 'STALE_BINDING')
  } else {
    if (c.remaining._tag === 'Transferred' && c.remaining.to._tag === 'Mate') {
      check(c.remaining.to.trackId !== trackId, 'SELF_TRANSFER')
      current(s.db, c.remaining.to.trackId)
    }
    s.db.put('tracks', trackId, { ...t, retired: true })
  }
  const eventId = record(s, trackId, source(a), c.verb === 'assignment.revoke'
    ? { _tag: 'Revoked', generation, reason: c.reason }
    : { _tag: 'Retired', reason: c.reason, review: c.review, remaining: c.remaining })
  s.db.remove('assignments', trackId)
  s.db.remove('offers', trackId)
  const managed = !!s.db.get('bindings', trackId)?.resourceId
  if (managed) s.db.remove('bindings', trackId)
  else s.companion.revoke(trackId)
  return { eventId, released: managed ? 'ownership-fenced' : 'binding-only' }
}
