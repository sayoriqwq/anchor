import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { approval, decision, denied, judgment, ok, question, report, rig, trackId } from './rig.mjs'

const fields = { trackId, title: 'Isolated', status: 'active', lifetime: 'standing' }
const envelope = { agentContent: { form: 'Fact', text: 'Build ran' }, quotedUser: 'Explain', quotedOrigin: 'user:1' }
const tell = { trackId, mode: 'queue', envelope }
function dbAt(r, file = 'logbook') { return new DatabaseSync(join(r.root, `.anchor/${file}.sqlite`)) }
function withDb(r, run, file) {
  const db = dbAt(r, file)
  try { return run(db) } finally { db.close() }
}

test('status is passive, concurrent explicit cold starts converge, workspace lock spans different sockets', async t => {
  const r = rig(t)
  denied(await r.cli(null, 'daemon.status'))
  assert.ok(!existsSync(r.runtime))
  assert.equal((await r.cli(null, 'view')).state, 'unknown')
  assert.ok(!existsSync(r.runtime))
  const starts = await Promise.all(Array.from({ length: 6 }, () => r.start()))
  assert.equal(new Set(starts.map(x => x.daemonId)).size, 1)
  assert.equal(lstatSync(r.socketPath).mode & 0o777, 0o600)
  assert.equal(lstatSync(r.runtime).mode & 0o777, 0o700)
  denied(await r.wire(r.operator, 'view'), 'NOT_INITIALIZED')
  assert.ok(!existsSync(join(r.root, '.anchor')))
  denied(await r.wire(null, 'workspace.init', { name: 'wrong' }), 'USER_REQUIRED')
  const w = ok(await r.wire(r.operator, 'workspace.init', { name: 'here' }, { op: 'init' }))
  assert.deepEqual(ok(await r.wire(r.operator, 'workspace.init', { name: 'here' }, { op: 'init' })), w)
  const sub = join(r.root, 'child')
  const alias = join(r.base, 'link')
  mkdirSync(sub)
  symlinkSync(sub, alias)
  const calls = await Promise.all([r.root, '@here', sub, alias].map(workspace =>
    r.wire(r.operator, 'track.open', fields, { op: 'same', workspace })))
  assert.equal(new Set(calls.map(c => ok(c).eventId)).size, 1)
  assert.equal(ok(await r.wire(r.operator, 'history')).length, 1)
  denied(await r.wire(r.operator, 'track.open', { ...fields, title: 'changed' }, { op: 'same' }), 'OPERATION_CONFLICT')
  const other = rig(t)
  await other.start()
  denied(await other.wire(other.operator, 'view', {}, { workspace: alias }), 'LOCKED')
  assert.equal(ok(await r.wire(r.operator, 'view')).workspace, w.workspace)
  denied(await r.raw(null, {}, '/v2/call'), 'WIRE_VERSION')
  assert.equal(ok(await r.cli(null, 'daemon.status')).daemonId, starts[0].daemonId)
})

test('isolated subscriptions cover local changes, are bounded to a workspace and are revoked on takeover', async t => {
  const r = rig(t)
  const { w, fm, mate } = await r.setup()
  const workspace = join(r.base, 'second')
  mkdirSync(workspace)
  const second = ok(await r.wire(r.operator, 'workspace.init', { name: 'other', nudge: 'off' }, { workspace }))
  const other = await r.lease(undefined, workspace)
  assert.notEqual(second.workspace, w.workspace)
  const path = `/v1/changes?workspace=${encodeURIComponent(r.root)}`
  const forbidden = await r.http(null, path)
  assert.notEqual(forbidden.statusCode, 200)
  forbidden.resume()
  const stream = await r.http(fm, path)
  t.after(() => stream.destroy())
  stream.on('error', () => {})
  let content = ''
  stream.on('data', data => { content += data })
  await once(stream, 'data')
  assert.match(content, /event: ready/)
  ok(await r.wire(other, 'track.open', fields, { workspace }))
  const m2 = await r.attach(other, 0, trackId, workspace)
  ok(await r.wire(m2, 'report', { trackId, report }, { workspace, op: 'both' }))
  denied(await r.wire(mate, 'report', { trackId, report }, { workspace }), 'UNBOUND')
  const notice = { noticeId: '1', kind: 'error', workspace: second.workspace, summary: 'problem', evidence: 'code 1' }
  denied(await r.wire(null, 'notice.emit', { notice }), 'WRONG_WORKSPACE')
  ok(await r.wire(null, 'notice.emit', { notice }, { workspace }))
  assert.equal(ok(await r.wire(fm, 'view')).inbox.length, 0)
  assert.equal(ok(await r.wire(other, 'view', {}, { workspace })).inbox.length, 1)
  assert.doesNotMatch(content, /change/)
  const edge = once(stream, 'data')
  ok(await r.wire(fm, 'tell', tell))
  await edge
  assert.match(content, /event: change\ndata: \{\}/)
  assert.doesNotMatch(content, /Build ran|Explain/)
  ok(await r.wire(mate, 'report', { trackId, report }, { op: 'both' }))
  assert.ok(!ok(await r.wire(m2, 'mailbox.pull', {}, { workspace })).queue.some(x => x._tag === 'Tell'))
  const closed = new Promise(resolve => stream.once('close', resolve))
  await r.lease(fm.generation)
  await closed
  assert.equal(ok(await r.wire(other, 'identity', {}, { workspace })).generation, 1)
})

test('crash restart: persisted claims fence stale processes, operator rebind preserves both unread sources and receipts', async t => {
  const r = rig(t)
  const { w, fm, mate } = await r.setup()
  const { wire, operator } = r
  ok(await wire(operator, 'approval.grant', { trackId, approval }))
  const { pendingId } = ok(await wire(mate, 'pending.open', { trackId, question }))
  ok(await wire(fm, 'pending.resolve', { trackId, pendingId, resolution: 'saved answer' }))
  const a = ok(await wire(fm, 'tell', tell))
  const b = ok(await wire(fm, 'tell', { ...tell, mode: 'steer' }))
  ok(await wire(mate, 'mailbox.ack', { items: [a.item] }))
  const notice = { noticeId: 'n', workspace: w.workspace, kind: 'lost', summary: 'stopped', evidence: 'log:42' }
  ok(await wire(null, 'notice.emit', { notice }))
  const snapshot = ok(await wire(mate, 'mailbox.pull'))
  const id = snapshot.queue.find(i => i._tag === 'PendingResolved').id
  // Abort after the real endpoint committed but before reading the reply, then reconcile using the same opId.
  const lost = await r.http(mate, '/v1/call', { workspace: r.root, opId: 'lost', command: { verb: 'report', trackId, report } })
  lost.destroy()
  const oldDaemon = ok(await wire(mate, 'identity')).daemonId
  await r.stop('SIGKILL')
  denied(await r.cli(null, 'daemon.status'))
  const restart = await r.start()
  assert.notEqual(restart.daemonId, oldDaemon)
  const state = ok(await wire(operator, 'view'))
  assert.equal(state.now[0].assignment.mode, 'companion')
  assert.equal(state.now[0].presence.state, 'unknown')
  assert.equal(state.now[0].connection, 'rebind-required')
  assert.equal(state.inbox[0].detail.notice.noticeId, 'n')
  assert.ok(state.lease.reconnectRequired)
  assert.equal(ok(await wire(mate, 'operation.get', { id: 'lost' })).result.eventId, state.now[0].progress.version)
  denied(await wire(mate, 'report', { trackId, report }, { op: 'lost' }), 'STALE_BINDING')
  denied(await wire(fm, 'mailbox.pull'), 'STALE_LEASE')
  const next = await r.lease(fm.generation)
  assert.equal(next.generation, 2)
  const fresh = await r.attach(next, mate.generation)
  const restored = ok(await wire(fresh, 'mailbox.pull'))
  assert.deepEqual(restored.steer, snapshot.steer)
  assert.equal(restored.steer[0].id, b.item)
  assert.equal(restored.queue.find(i => i.id === id).resolution, 'saved answer')
  assert.ok(!restored.queue.some(i => i.id === a.item))
  assert.ok(restored.queue.some(i => i._tag === 'Brief' && i.approvalIds.includes('grant')))
  const binding = withDb(r, db => JSON.parse(db.prepare('SELECT body FROM bindings').get().body), 'local')
  assert.equal(binding.resumeFrom, 'handle-0')
  assert.equal(binding.resumeHandle, 'handle-1')
  ok(await wire(fresh, 'mailbox.ack', { items: [id, b.item] }))
  await delay(210)
  assert.equal(ok(await wire(next, 'nudge.collect')).batch, null)
  const history = JSON.stringify(ok(await wire(operator, 'history')))
  assert.ok(!history.includes('handle-') && !history.includes(readFileSync(mate.file, 'utf8')) && !history.includes(mate.claim))
})

test('append-only triggers, atomic rollback of judgment + decision, failed report fallback and honest decode faults', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  const { wire, operator } = r
  withDb(r, db => {
    for (const sql of ["UPDATE audit SET track='x'", 'DELETE FROM audit', 'INSERT OR REPLACE INTO audit SELECT * FROM audit'])
      assert.throws(() => db.exec(sql), /append-only/)
    db.exec(`CREATE TRIGGER artificial_failure BEFORE INSERT ON progress BEGIN SELECT RAISE(ABORT,'injected disk fault'); END;`)
  })
  const failure = ok(await wire(mate, 'report', { trackId, report }))
  assert.equal(failure.status, 'blocked')
  assert.match(failure.reason, /injected disk fault/)
  assert.equal(ok(await wire(fm, 'mailbox.pull')).queue[0].pendingId, failure.pendingId)
  withDb(r, db => db.exec('DROP TRIGGER artificial_failure'))
  const { eventId } = ok(await wire(mate, 'report', { trackId, report }))
  const { returnId } = ok(await wire(mate, 'return', { trackId, reportEventId: eventId, message: 'done' }))
  ok(await wire(mate, 'decision.record', { trackId, decision }))
  const before = ok(await wire(operator, 'history'))
  denied(await wire(operator, 'accept', { trackId, returnId, judgment, scopeRevision: decision }, { op: 'atomic' }), 'DECISION_EXISTS')
  assert.deepEqual(ok(await wire(operator, 'history')), before)
  assert.equal(ok(await wire(operator, 'view')).inbox.length, 1)
  assert.equal(ok(await wire(operator, 'operation.get', { id: 'atomic' })).committed, false)
  withDb(r, db => db.exec("UPDATE tracks SET id='wrong-key'"))
  denied(await wire(operator, 'view'), 'CORRUPT_STATE')
  withDb(r, db => db.exec("UPDATE tracks SET id='sample'; UPDATE progress SET body='{}'"))
  denied(await wire(operator, 'view'), 'CORRUPT_STATE')
  assert.equal(ok(await wire(mate, 'identity')).generation, 1)
})

for (const damage of ['missing', 'corrupt']) test(`${damage} local file: never rebuild or infer delivery`, async t => {
  const r = rig(t)
  await r.setup()
  await r.stop()
  const path = join(r.root, '.anchor/local.sqlite')
  if (damage === 'missing') unlinkSync(path)
  else writeFileSync(path, 'not a database')
  await r.start()
  const state = ok(await r.wire(r.operator, 'view'))
  assert.match(state.degraded, /verify delivery/)
  assert.equal(state.now[0].assignment.generation, 1)
  assert.equal(state.now[0].connection, 'rebind-required')
  assert.equal(ok(await r.wire(r.operator, 'history')).length, 2)
  denied(await r.wire(r.operator, 'track.status', { trackId, status: 'done', reason: 'blocked' }), 'REPAIR_REQUIRED')
  if (damage === 'missing') assert.equal(existsSync(path), false)
  else assert.equal(readFileSync(path, 'utf8'), 'not a database')
})
