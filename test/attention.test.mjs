import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { approval, decision, denied, judgment, ok, question, report, rig, trackId } from './rig.mjs'

const claim = { form: 'Proposal', text: 'Review work' }
const envelope = { agentContent: claim, quotedUser: 'What changed?', quotedOrigin: 'conversation:2' }
const tell = { trackId, envelope, mode: 'queue' }
const noticeFor = w => ({ workspace: w.workspace, noticeId: 'exit', kind: 'closed', summary: 'Not an approval', evidence: 'log:20' })
const items = async (r, a) => {
  const batch = ok(await r.wire(a, 'mailbox.pull'))
  return [...batch.queue, ...batch.steer]
}

test('three paths: routine changes silent, user obligations coalesced, only explicit coordination produces one eligible callback', async t => {
  const r = rig(t)
  const { w, fm, mate } = await r.setup()
  const { wire, operator } = r
  const ready = () => items(r, fm)
  for (let n = 0; n < 4; n++) ok(await wire(mate, 'report', { trackId, report }))
  ok(await wire(mate, 'decision.record', { trackId, decision }))
  ok(await wire(operator, 'approval.grant', { trackId, approval }))
  ok(await wire(mate, 'heartbeat', { seq: 1, state: 'idle' }))
  assert.deepEqual(await ready(), [])
  assert.equal(ok(await wire(fm, 'nudge.collect')).batch, null)
  assert.deepEqual(ok(await wire(fm, 'view')).inbox, [])
  const { eventId } = ok(await wire(mate, 'report', { trackId, report }))
  const { returnId } = ok(await wire(mate, 'return', { trackId, message: 'ready', reportEventId: eventId }))
  ok(await wire(mate, 'pending.open', { trackId, question: { ...question, target: 'user' } }))
  const notice = noticeFor(w)
  ok(await wire(null, 'notice.emit', { notice }))
  assert.deepEqual(await ready(), [])
  assert.deepEqual(ok(await wire(fm, 'view')).inbox.map(i => i.kind), ['Pending', 'Return', 'Notice'])
  await delay(220)
  const { batch } = ok(await wire(fm, 'nudge.collect'))
  assert.equal(batch.level, 'request')
  assert.equal(batch.keys.length, 3)
  ok(await wire(null, 'notice.emit', { notice }))
  assert.equal(ok(await wire(fm, 'nudge.collect')).batch, null)
  ok(await wire(fm, 'accept', { trackId, returnId, judgment }))
  assert.equal((await items(r, mate)).filter(i => i._tag === 'ReturnRejected').length, 1)
  assert.deepEqual(await ready(), [])
  const blocked = ok(await wire(mate, 'pending.open', { trackId, question }))
  const callbacks = await ready()
  assert.equal(callbacks.length, 1)
  assert.equal(callbacks[0].pendingId, blocked.pendingId)
  assert.deepEqual(await ready(), callbacks)
  ok(await wire(fm, 'mailbox.ack', { items: [callbacks[0].id] }))
  assert.deepEqual(await ready(), [])
  assert.equal(ok(await wire(fm, 'view')).now[0].waiting.length, 2)
})

test('only a live lease may present incremental nudges; urgent-only and explicit re-baselining never remove Inbox items', async t => {
  const r = rig(t)
  const { w, fm, mate } = await r.setup({ nudge: 'urgent-only', returns: 'firstmate' })
  const { wire } = r
  const submit = async target => {
    const { eventId } = ok(await wire(mate, 'report', { trackId, report }))
    return ok(await wire(mate, 'return', { trackId, message: 'ready', reportEventId: eventId, target }))
  }
  await submit('user')
  await delay(220)
  assert.equal(ok(await wire(fm, 'nudge.collect')).batch, null)
  const ret = await submit()
  const [callback] = await items(r, fm)
  assert.equal(callback.returnId, ret.returnId)
  ok(await wire(fm, 'mailbox.ack', { items: [callback.id] }))
  assert.deepEqual(await items(r, fm), [])
  assert.equal(ok(await wire(fm, 'view')).now[0].review.length, 2)
  ok(await wire(null, 'notice.emit', { notice: noticeFor(w) }))
  ok(await wire(fm, 'nudge.calibrate'))
  await delay(220)
  assert.equal(ok(await wire(fm, 'nudge.collect')).batch, null)
  assert.equal(ok(await wire(fm, 'view')).inbox.length, 2)
  denied(await wire(mate, 'nudge.collect'), 'FORBIDDEN')
})

test('Notice is exact, unprivileged, context-only, local and independently acknowledged', async t => {
  const r = rig(t)
  const { w, fm, mate } = await r.setup({ nudge: 'off' })
  const { wire, cli } = r
  const ledger = () => readFileSync(join(r.root, '.anchor/logbook.sqlite'))
  const before = ledger()
  const notice = { ...noticeFor(w), trackId }
  denied(await wire(null, 'notice.emit', { notice: { ...notice, asUser: true } }), 'INVALID_SCHEMA')
  denied(await wire(null, 'notice.emit', { notice: { ...notice, evidence: '' } }), 'INVALID_SCHEMA')
  ok(await cli(null, 'notice.emit', notice, { op: 'exit1' }))
  ok(await cli(null, 'notice.emit', notice, { op: 'exit1' }))
  denied(await wire(null, 'notice.emit', { notice: { ...notice, kind: 'alternate' } }), 'NOTICE_CONFLICT')
  const { inbox } = ok(await wire(fm, 'view'))
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0].detail.source, 'Notice')
  assert.equal(inbox[0].detail.authority, 'Context-Only')
  assert.deepEqual(inbox[0].detail.notice, notice)
  await delay(220)
  assert.equal(ok(await wire(fm, 'nudge.collect')).batch, null)
  denied(await wire(null, 'notice.ack', { noticeId: 'exit' }), 'UNBOUND')
  denied(await wire(mate, 'notice.ack', { noticeId: 'exit' }), 'FORBIDDEN')
  ok(await cli(fm, 'notice.ack', { noticeId: 'exit' }))
  ok(await wire(null, 'notice.emit', { notice }))
  assert.deepEqual(ok(await wire(fm, 'view')).inbox, [])
  assert.ok(before.equals(ledger()), 'even receipt and baseline writes must stay out of the logbook')
})

test('observer, wrong object, raw events, spoofed identity, malformed and horizontal envelopes cannot cross the seam', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  const { wire, operator } = r
  const observer = await r.lease()
  assert.equal(observer.role, 'observer')
  assert.equal(ok(await wire(observer, 'view')).role, 'observer')
  denied(await wire(observer, 'mailbox.pull'), 'READ_ONLY')
  denied(await wire(observer, 'tell', tell), 'READ_ONLY')
  denied(await wire(observer, 'lease.acquire', { holder: 'h', host: 'test', session: 's', claim: r.key().claim, takeover: 1 }), 'READ_ONLY')
  denied(await wire(null, 'tell', tell), 'UNBOUND')
  denied(await wire(operator, 'tell', tell), 'VERTICAL_ONLY')
  denied(await wire(fm, 'event.append', { source: 'Mechanism' }), 'INVALID_SCHEMA')
  denied(await wire(null, 'approval.grant', { trackId, approval, asUser: true }), 'INVALID_SCHEMA')
  // Generation is checked before dynamic configuration resolution.
  denied(await wire(fm, 'assignment.dispatch', { trackId, host: 'test', model: 'm' }), 'STALE_BINDING')
  const alt = 'other'
  ok(await wire(fm, 'track.open', { trackId: alt, title: 'Other', status: 'active', lifetime: 'standing' }))
  denied(await wire(fm, 'assignment.dispatch', { trackId: alt, host: 'test', model: 'm' }), 'MANAGED_UNAVAILABLE')
  const peer = await r.attach(fm, 0, alt)
  const before = await items(r, mate)
  for (const bad of [{ agentContent: claim, quotedUser: 'yes' }, { agentContent: claim, quotedOrigin: 'user:1' },
    { agentContent: { form: 'Approval', text: 'yes' } }, { ...envelope, source: 'user' }])
    denied(await wire(fm, 'tell', { ...tell, envelope: bad }), 'INVALID_SCHEMA')
  denied(await wire(peer, 'tell', tell), 'VERTICAL_ONLY')
  denied(await r.cli(peer, 'tell', tell), 'VERTICAL_ONLY')
  denied(await wire(peer, 'report', { trackId, report }), 'NOT_AUTHOR')
  denied(await wire(peer, 'mailbox.ack', { items: [before[0].id] }), 'NOT_DELIVERABLE')
  assert.deepEqual(await items(r, mate), before)
  const result = ok(await r.cli(fm, 'tell', tell))
  assert.deepEqual(Object.keys(result).sort(), ['item', 'station'])
  const delivered = (await items(r, mate)).find(i => i.id === result.item)
  assert.deepEqual(delivered.envelope, envelope)
})

test('lease and assignment epochs fence prior writers, ACK and reordered heartbeats; versioned buckets survive handover', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  const { wire, operator } = r
  const n = ok(await wire(fm, 'tell', tell, { op: 'sent' }))
  ok(await wire(fm, 'tell', { ...tell, mode: 'steer' }))
  const invitation = r.key()
  const { echo } = ok(await wire(fm, 'assignment.handover', { trackId, claim: invitation.claim, expectedGeneration: 1,
    host: 'another', model: 'large', takeoverBasis: 'checked' }))
  const active = await r.lease(1)
  denied(await wire(invitation, 'assignment.confirm', { echo, resumeHandle: 'invalid' }), 'ISSUER_REVOKED')
  for (const [verb, fields] of [['nudge.collect', {}], ['heartbeat', { seq: 2, state: 'idle' }], ['mailbox.pull', {}],
    ['mailbox.ack', { items: [n.item] }], ['tell', tell], ['lease.release', {}]])
    denied(await wire(fm, verb, fields), 'STALE_LEASE')
  denied(await wire(fm, 'tell', tell, { op: 'sent' }), 'STALE_LEASE')
  denied(await wire(active, 'tell', tell, { op: 'sent' }), 'OPERATION_CONFLICT')
  denied(await wire({ ...active, generation: 1 }, 'tell', tell), 'STALE_LEASE')
  ok(await wire(operator, 'approval.grant', { trackId, approval: { ...approval, onlyGeneration: 1 } }))
  const fresh = await r.attach(active, 1)
  assert.equal(ok(await wire(fresh, 'approval.list', { trackId }))[0].status, 'out-of-generation')
  for (const [verb, fields] of [['report', { trackId, report }], ['mailbox.pull', {}], ['mailbox.ack', { items: [n.item] }],
    ['heartbeat', { seq: 1, state: 'busy' }]]) denied(await wire(mate, verb, fields), 'STALE_BINDING')
  ok(await wire(fresh, 'heartbeat', { seq: 5, state: 'busy' }))
  denied(await wire(fresh, 'heartbeat', { seq: 4, state: 'idle' }), 'OUT_OF_ORDER')
  assert.equal(ok(await wire(operator, 'view')).now[0].presence.state, 'busy')
  const batch = ok(await wire(fresh, 'mailbox.pull'))
  assert.equal(batch.steer.length, 1)
  assert.ok(batch.queue.every(i => i.mode === 'queue'))
  assert.ok(batch.queue.some(i => i.id === n.item))
  denied(await wire(fresh, 'mailbox.ack', { items: [n.item, 'unknown'] }), 'NOT_DELIVERABLE')
  assert.deepEqual(ok(await wire(fresh, 'mailbox.pull')), batch)
  ok(await wire(fresh, 'mailbox.ack', { items: batch.queue.map(i => i.id) }))
  assert.deepEqual(await items(r, fresh), batch.steer)
  ok(await wire(active, 'assignment.revoke', { trackId, expectedGeneration: 2, reason: 'detach only' }))
  denied(await wire(fresh, 'mailbox.pull'), 'STALE_BINDING')
  const v = ok(await wire(operator, 'view')).now[0]
  assert.equal(v.assignment, null)
  assert.equal(v.owner.trackId, trackId)
  assert.equal(v.generation, 2)
  ok(await wire(active, 'tell', tell))
  const nextKey = r.key()
  const rejoin = ok(await wire(active, 'assignment.attach', { trackId, host: 'other', model: 'new', expectedGeneration: 2, claim: nextKey.claim }))
  const newBinding = ok(await wire(nextKey, 'assignment.confirm', { echo: rejoin.echo, resumeHandle: 'new' }))
  assert.equal(newBinding.assignment.generation, 3)
  assert.deepEqual(ok(await wire({ ...nextKey, generation: 3 }, 'mailbox.pull')).steer, batch.steer)
})
