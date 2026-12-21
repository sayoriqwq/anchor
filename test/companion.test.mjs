import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { approval, decision, denied, judgment, ok, question, report, rig, trackId } from './rig.mjs'

test('actual CLI: fresh processes recover the complete answer, rework and correction independently of the view', async t => {
  const r = rig(t)
  await r.start()
  const { cli, operator, base } = r
  const workspace = ok(await cli(operator, 'workspace.init', { name: 'lab' }, { op: 'init' }))
  const fm = { file: join(base, 'first') }
  const mate = { file: join(base, 'mate') }
  const first = ok(await cli(fm, 'key'))
  fm.generation = ok(await cli(operator, 'lease.acquire', { ...first, holder: 'test', host: 'fixture', session: 'local' })).generation
  ok(await cli(fm, 'track.open', { trackId, title: 'Test', lifetime: 'one_shot', status: 'parked' }))
  ok(await cli(fm, 'track.status', { trackId, status: 'active', reason: 'go' }))
  const claim = ok(await cli(mate, 'key'))
  const { echo } = ok(await cli(fm, 'assignment.attach', { ...claim, trackId, model: 'm', host: 'app', expectedGeneration: 0 }))
  const before = ok(await cli(operator, 'view')).now[0]
  assert.equal(before.assignment, null)
  assert.equal(before.awaitingConfirmation, true)
  const endpoint = ok(await cli(mate, 'endpoint'))
  assert.equal(endpoint.workspace, workspace.workspace)
  for (const k of Object.keys(endpoint)) assert.equal(echo[k], endpoint[k])
  denied(await cli(mate, 'assignment.confirm', { echo: { ...echo, daemonId: 'wrong' }, resumeHandle: 'x' }), 'ECHO_MISMATCH')
  mate.generation = ok(await cli(mate, 'assignment.confirm', { echo, resumeHandle: 'external' })).assignment.generation
  const pull = async () => ok(await cli(mate, 'mailbox.pull')).queue
  const brief = await pull()
  assert.equal(brief[0]._tag, 'Brief')
  ok(await cli(mate, 'mailbox.ack', { items: [brief[0].id] }))
  const { pendingId } = ok(await cli(mate, 'pending.open', { trackId, question }))
  const incoming = ok(await cli(fm, 'mailbox.pull')).queue
  assert.equal(incoming[0].pendingId, pendingId)
  ok(await cli(fm, 'mailbox.ack', { items: [incoming[0].id] }))
  assert.equal(ok(await cli(fm, 'view')).now[0].waiting.length, 1)
  const resolution = 'A 完整答复\nSecond line, including source and constraints.'
  ok(await cli(fm, 'pending.resolve', { trackId, pendingId, resolution }))
  const answers = await pull()
  assert.equal(answers[0]._tag, 'PendingResolved')
  assert.equal(answers[0].resolution, resolution)
  assert.equal(answers[0].pendingId, pendingId)
  assert.deepEqual(await pull(), answers)
  const items = [answers[0].id]
  const { eventId: reportEventId } = ok(await cli(mate, 'report', { trackId, report }))
  denied(await cli(mate, 'return', { trackId, reportEventId, message: 'first' }), 'WAITING_FOR_RESOLUTION_OR_ACK')
  ok(await cli(mate, 'mailbox.ack', { items }))
  ok(await cli(mate, 'mailbox.ack', { items }))
  assert.deepEqual(await pull(), [])
  ok(await cli(fm, 'lease.release'))
  const { returnId } = ok(await cli(mate, 'return', { trackId, reportEventId, message: 'first' }))
  const next = await r.lease()
  assert.equal(ok(await cli(next, 'view')).inbox[0].detail.returnId, returnId)
  assert.deepEqual(ok(await cli(next, 'mailbox.pull')).queue, [])
  denied(await cli(mate, 'accept', { trackId, returnId, judgment }), 'FORBIDDEN')
  ok(await cli(next, 'accept', { trackId, returnId, judgment, scopeRevision: decision }))
  const [retry] = await pull()
  assert.equal(retry._tag, 'ReturnRejected')
  for (const k of ['reason', 'origin', 'userBasis']) assert.equal(retry[k], judgment[k])
  assert.equal(retry.returnId, returnId)
  assert.equal(ok(await cli(operator, 'view')).now[0].waiting.length, 0)
  const fresh = ok(await cli(mate, 'report', { trackId, report: { ...report, message: 'fixed' } }))
  const fixed = ok(await cli(mate, 'return', { trackId, reportEventId: fresh.eventId, message: 'second' }))
  assert.deepEqual(await pull(), [])
  ok(await cli(operator, 'accept', { trackId, returnId: fixed.returnId, judgment: { ...judgment, outcome: 'accepted' } }))
  const done = ok(await cli(operator, 'view'))
  assert.equal(done.now[0].status, 'done')
  assert.equal(done.now[0].assignment.host, 'app')
  assert.deepEqual(done.inbox, [])
  const local = new DatabaseSync(join(r.root, '.anchor/local.sqlite'), { readOnly: true })
  try {
    assert.equal(local.prepare('SELECT count(*) AS n FROM mailbox').get().n, 1)
    for (const row of local.prepare('SELECT body FROM operations').all()) {
      assert.ok(!row.body.includes('Second line') && !row.body.includes(judgment.reason))
    }
  } finally { local.close() }
})

test('governance: replacement, approval, latest-report gate, judgment correction, phase and retirement', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  const { wire, operator } = r
  const cmd = (a, verb, fields = {}) => wire(a, verb, { trackId, ...fields })
  const first = ok(await cmd(mate, 'pending.open', { question }))
  const second = ok(await cmd(mate, 'pending.open', { question: { kind: 'decision', message: 'What?', basis: 'budget',
    target: 'user', options: [{ choice: 'wait', cost: 'time' }] }, replace: { pendingId: first.pendingId, reason: 'new data' } }))
  assert.deepEqual(ok(await wire(fm, 'mailbox.pull')).queue, [])
  denied(await cmd(fm, 'pending.resolve', { pendingId: first.pendingId, resolution: 'late' }), 'NOT_OPEN')
  denied(await cmd(fm, 'pending.resolve', { pendingId: second.pendingId, resolution: 'wrong' }), 'WRONG_TARGET')
  denied(await cmd(fm, 'assignment.revoke', { expectedGeneration: 1, reason: 'stop' }), 'UNSETTLED')
  ok(await cmd(operator, 'pending.resolve', { pendingId: second.pendingId, resolution: 'go' }))
  const queue = ok(await wire(mate, 'mailbox.pull')).queue
  ok(await wire(mate, 'mailbox.ack', { items: queue.map(i => i.id) }))
  denied(await cmd(mate, 'approval.grant', { approval }), 'USER_REQUIRED')
  denied(await cmd(fm, 'approval.grant', { approval }), 'USER_REQUIRED')
  ok(await cmd(operator, 'approval.grant', { approval }))
  ok(await cmd(operator, 'approval.revoke', { approvalId: approval.approvalId, reason: 'change', origin: 'user:3' }))
  ok(await cmd(mate, 'decision.record', { decision }))
  ok(await cmd(operator, 'decision.record', { decision: { ...decision, supersedes: decision.decisionId, decisionId: 'next' } }))
  assert.equal(ok(await cmd(mate, 'decision.list'))[0].supersededBy, 'next')
  const old = ok(await cmd(mate, 'report', { report }))
  ok(await cmd(mate, 'report', { report }))
  const blocked = ok(await cmd(mate, 'return', { reportEventId: old.eventId, message: 'bad' }))
  assert.equal(blocked.code, 'REPORT_REQUIRED')
  assert.equal(ok(await wire(fm, 'mailbox.pull')).queue[0].pendingId, blocked.pendingId)
  const latest = ok(await cmd(mate, 'report', { report }))
  const { returnId } = ok(await cmd(mate, 'return', { reportEventId: latest.eventId, message: 'fix', target: 'firstmate' }))
  assert.equal(ok(await wire(fm, 'mailbox.pull')).queue[0]._tag, 'ReturnSubmitted')
  const retire = { reason: 'end', review: { _tag: 'None' }, remaining: { _tag: 'NoneRemaining' } }
  denied(await cmd(operator, 'track.retire', retire), 'UNSETTLED')
  const prior = ok(await cmd(fm, 'accept', { returnId, judgment }))
  denied(await cmd(fm, 'accept', { returnId, judgment }), 'JUDGMENT_CONFLICT')
  ok(await cmd(fm, 'accept', { returnId, corrects: prior.eventId, judgment: { ...judgment, outcome: 'accepted' } }))
  assert.deepEqual(ok(await wire(mate, 'mailbox.pull')).queue, [])
  ok(await cmd(operator, 'track.lifetime', { lifetime: 'standing', reason: 'maintenance' }))
  ok(await cmd(mate, 'phase.close', { review: retire.review, summary: 'done', evidence: 'log', cleanup: 'none' }))
  assert.equal(ok(await wire(mate, 'view')).now[0].status, 'active')
  ok(await cmd(operator, 'track.lifetime', { lifetime: 'one_shot', reason: 'end' }))
  ok(await cmd(operator, 'track.retire', retire))
  assert.deepEqual(ok(await wire(operator, 'view')).now, [])
  assert.equal(ok(await cmd(operator, 'history')).at(-1).fact._tag, 'Retired')
  denied(await wire(mate, 'mailbox.pull'), 'STALE_BINDING')
  denied(await cmd(fm, 'track.open', { title: 'again', lifetime: 'one_shot', status: 'active' }), 'TRACK_EXISTS')
})
