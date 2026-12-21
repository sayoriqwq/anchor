// Controlled admission/turn timing over real UDS and file SQLite. No vendor, model or desktop is contacted.
import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Workspaces, digest } from '../dist/daemon/workspaces.js'
import { http } from '../dist/daemon/http.js'
import { denied, judgment, ok, question, report, rig, trackId } from './rig.mjs'

const dispatch = { trackId, host: 'test', model: 'small' }
const track = { trackId, status: 'active', title: 'Sample', lifetime: 'standing' }
const tell = { trackId, mode: 'queue', envelope: { agentContent: { form: 'Fact', text: 'Check output' },
  quotedUser: 'check the log', quotedOrigin: 'review:2' } }
const handover = { ...dispatch, mode: 'managed', expectedGeneration: 1, takeoverBasis: 'switched' }
const ack = p => ({ items: p.items.map(i => i.id) })
async function eventually(get) {
  for (let i = 0; i < 180; i++) {
    const v = await get()
    if (v) return v
    await delay(10)
  }
  assert.fail('timed out waiting for managed host')
}
async function lab(t) {
  let cleanup
  const r = rig({ after(f) { cleanup = f } })
  mkdirSync(r.runtime, { mode: 0o700 })
  const sessions = []
  const hooks = {}
  const driver = {
    mode: 'managed', resolve: ({ host, model }) => ({ host, model }),
    async prepare(intent, signal) {
      const actor = { ...r.key(), generation: intent.generation }
      const state = { actor, intent, signal, packets: [], releases: 0, observation: { state: 'idle' },
        evidence: { ...intent, resumeHandle: intent.resumeHandle ?? `ref-${intent.resourceId}`, claim: actor.claim },
        observe: () => state.observation,
        async deliver(packet) {
          state.packets.push(packet)
          return await hooks.deliver?.(packet, state) ?? { status: 'accepted' }
        },
        async release() { state.releases++; await hooks.release?.(state) },
        change(observation) { state.observation = observation; signal() },
      }
      sessions.push(state)
      await hooks.prepare?.(state)
      return state
    },
  }
  const k = r.key()
  r.operator.file = k.file
  let server, workspaces
  async function open() {
    workspaces = new Workspaces(r.runtime, digest(readFileSync(k.file, 'utf8')), r.socketPath, () => driver)
    server = http(workspaces)
    server.listen(r.socketPath)
    await once(server, 'listening')
    chmodSync(r.socketPath, 0o600)
  }
  async function close() {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await workspaces.close()
  }
  await open()
  t.after(async () => { await close(); await cleanup() })
  const { wire, operator } = r
  const w = ok(await wire(operator, 'workspace.init', { name: 'lab' }))
  const fm = await r.lease()
  ok(await wire(fm, 'track.open', track))
  const view = async () => ok(await wire(operator, 'view'))
  return { ...r, sessions, hooks, fm, w, view, async restart() { await close(); await open() } }
}

test('one-shot launch proof, stale issuer at commit, per-Track serialization and cross-workspace progress', async t => {
  const { wire, operator, sessions, hooks, fm, lease, view, base } = await lab(t)
  const waiting = Promise.withResolvers()
  const ready = Promise.withResolvers()
  hooks.prepare = async target => {
    if (target.intent.trackId !== trackId || sessions.length !== 1) return
    denied(await wire(target.actor, 'identity'), 'UNBOUND')
    ready.resolve()
    await waiting.promise
  }
  const first = wire(fm, 'assignment.dispatch', dispatch, { op: 'first' })
  await ready.promise
  assert.equal((await view()).now[0].assignment, null)
  assert.equal(sessions[0].packets.length, 0)
  const again = wire(fm, 'assignment.dispatch', dispatch, { op: 'first' })
  const second = 'elsewhere'
  ok(await wire(fm, 'track.open', { ...track, trackId: second }))
  ok(await wire(fm, 'assignment.dispatch', { ...dispatch, trackId: second }))
  const workspace = join(base, 'other')
  mkdirSync(workspace)
  const other = ok(await wire(operator, 'workspace.init', { name: second }, { workspace }))
  ok(await wire(operator, 'track.open', track, { workspace }))
  ok(await wire(operator, 'assignment.dispatch', dispatch, { workspace }))
  assert.equal(sessions.length, 3)
  assert.equal(sessions[2].intent.workspace, other.workspace)
  denied(await wire(sessions[2].actor, 'identity'), 'UNBOUND')
  const active = await lease(1)
  waiting.resolve()
  denied(await first, 'STALE_LEASE')
  denied(await again, 'STALE_LEASE')
  assert.equal(sessions[0].releases, 1)
  assert.equal(sessions.length, 3)
  assert.equal(ok(await wire(fm, 'operation.get', { id: 'first' })).committed, false)
  hooks.prepare = state => { state.evidence.workspace = 'wrong' }
  denied(await wire(active, 'assignment.dispatch', dispatch), 'LAUNCH_MISMATCH')
  assert.equal(sessions[3].releases, 1)
  assert.equal((await view()).now.find(v => v.trackId === trackId).generation, 0)
  hooks.prepare = undefined
  const [a, b] = await Promise.all([1, 2].map(() => wire(active, 'assignment.dispatch', dispatch, { op: 'retry' })))
  assert.deepEqual(ok(a), ok(b))
  assert.equal(ok(a).followUp.status, 'ready')
  assert.equal(sessions.length, 5)
  denied(await wire(active, 'assignment.dispatch', { ...dispatch, model: 'changed' }, { op: 'retry' }), 'OPERATION_CONFLICT')
  denied(await wire(active, 'assignment.dispatch', { ...dispatch, expectedGeneration: 1 }), 'ASSIGNMENT_CONFLICT')
})

test('commit before delivery, reentrant target tool, no competing pull, uncertain acceptance survives restart and exact resume', async t => {
  const { wire, operator, sessions, hooks, fm, lease, view, restart, root } = await lab(t)
  hooks.deliver = async (p, state) => {
    assert.equal(p.items[0]._tag, 'Brief')
    assert.equal(p.items[0].title, track.title)
    assert.equal(ok(await wire(state.actor, 'identity')).generation, 1)
    ok(await wire(state.actor, 'report', { trackId, report }))
    throw new Error('lost admission response')
  }
  const outcome = ok(await wire(fm, 'assignment.dispatch', dispatch, { op: 'launch' }))
  assert.equal(outcome.followUp.status, 'repair')
  assert.match(outcome.followUp.reason, /lost admission response/)
  assert.equal((await view()).now[0].assignment.mode, 'managed')
  assert.equal((await view()).inbox[0].kind, 'Notice')
  assert.equal(ok(await wire(fm, 'operation.get', { id: 'launch' })).followUp.status, 'repair')
  const original = sessions[0]
  denied(await wire(original.actor, 'mailbox.pull'), 'MANAGED_PUSH_ONLY')
  denied(await wire(original.actor, 'heartbeat', { seq: 3, state: 'busy' }), 'DRIVER_OWNS_PRESENCE')
  ok(await wire(fm, 'assignment.dispatch', dispatch, { op: 'launch' }))
  assert.equal(original.packets.length, 1)
  assert.equal(sessions.length, 1)
  hooks.deliver = undefined
  ok(await wire(fm, 'mailbox.retry', { batchId: original.packets[0].batchId, basis: 'checked missing' }))
  await eventually(() => original.packets[1])
  assert.deepEqual(ack(original.packets[0]), ack(original.packets[1]))
  await eventually(async () => (await view()).deliveries[0]?.status === 'accepted')
  await restart()
  const old = await view()
  assert.equal(old.deliveries[0].reconcile, true)
  assert.equal(old.now[0].presence.state, 'unknown')
  const next = await lease(1)
  ok(await wire(next, 'tell', tell))
  await delay(40)
  assert.equal(sessions.length, 1)
  const resume = { trackId, expectedGeneration: 1, basis: 'no surviving side effects' }
  hooks.prepare = state => { state.evidence.resumeHandle = 'another-file' }
  denied(await wire(next, 'assignment.resume', resume), 'LAUNCH_MISMATCH')
  assert.equal(sessions[1].releases, 1)
  hooks.prepare = undefined
  const rebound = ok(await wire(next, 'assignment.resume', resume))
  assert.equal(rebound.resumed, true)
  const fresh = sessions[2]
  assert.equal(fresh.intent.kind, 'resume')
  assert.equal(fresh.intent.resumeHandle, original.evidence.resumeHandle)
  assert.deepEqual(fresh.packets.flatMap(p => p.items.map(i => i._tag)), ['Tell'])
  denied(await wire(original.actor, 'mailbox.ack', ack(original.packets[1])), 'STALE_BINDING')
  const outstanding = ok(await wire(fresh.actor, 'mailbox.review', { batchId: original.packets[1].batchId }))
  assert.deepEqual(outstanding.items, original.packets[1].items)
  ok(await wire(fresh.actor, 'mailbox.ack', ack(outstanding)))
  ok(await wire(fresh.actor, 'mailbox.ack', ack(fresh.packets[0])))
  assert.deepEqual((await view()).deliveries, [])
  const db = new DatabaseSync(join(root, '.anchor', 'local.sqlite'), { readOnly: true })
  try {
    for (const row of db.prepare('SELECT body FROM batches').all()) assert.doesNotMatch(row.body, /Check output|Brief|Sample/)
  } finally { db.close() }
  assert.equal(ok(await wire(operator, 'history', { trackId })).filter(e => e.fact._tag === 'Dispatched').length, 1)
})

test('busy turn fences release, steer only hits that turn, idle queue coalesces, confirmation atomic, cancel stale rework', async t => {
  const { wire, operator, sessions, fm, view } = await lab(t)
  ok(await wire(fm, 'assignment.dispatch', dispatch))
  const m = sessions[0]
  ok(await wire(m.actor, 'mailbox.ack', ack(m.packets[0])))
  m.change({ state: 'busy', turn: 'live' })
  await eventually(async () => (await view()).now[0].presence.state === 'busy')
  denied(await wire(fm, 'assignment.handover', handover), 'MANAGED_BUSY')
  denied(await wire(fm, 'assignment.revoke', { trackId, expectedGeneration: 1, reason: 'cancel' }), 'MANAGED_BUSY')
  denied(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 1 }), 'MANAGED_BUSY')
  const ids = []
  for (let i = 0; i < 3; i++) ids.push(ok(await wire(fm, 'tell', tell)).item)
  const { pendingId } = ok(await wire(m.actor, 'pending.open', { trackId, question }))
  ok(await wire(fm, 'pending.resolve', { trackId, pendingId, resolution: 'read entire answer' }))
  ok(await wire(fm, 'tell', { ...tell, mode: 'steer' }))
  await eventually(() => m.packets[1])
  assert.equal(m.packets[1].mode, 'steer')
  assert.equal(m.packets[1].turn, 'live')
  assert.equal(m.packets[1].items.length, 1)
  assert.deepEqual(m.packets[1].items[0].envelope, tell.envelope)
  assert.equal(m.releases, 0)
  m.change({ state: 'idle' })
  const queue = await eventually(() => m.packets[2])
  assert.equal(queue.mode, 'queue')
  assert.deepEqual(queue.items.filter(i => i._tag === 'Tell').map(i => i.id).sort(), ids.sort())
  assert.equal(queue.items.find(i => i._tag === 'PendingResolved').resolution, 'read entire answer')
  denied(await wire(m.actor, 'mailbox.ack', { items: [ids[0]] }), 'PARTIAL_BATCH')
  assert.equal(ok(await wire(m.actor, 'mailbox.review', { batchId: queue.batchId })).items.length, 4)
  ok(await wire(m.actor, 'mailbox.ack', ack(queue)))
  ok(await wire(m.actor, 'mailbox.ack', ack(queue)))
  ok(await wire(m.actor, 'mailbox.ack', ack(m.packets[1])))
  m.change({ state: 'busy', turn: 'another' })
  const { eventId } = ok(await wire(m.actor, 'report', { trackId, report }))
  const { returnId } = ok(await wire(m.actor, 'return', { trackId, message: 'review', reportEventId: eventId }))
  const rejected = ok(await wire(operator, 'accept', { trackId, returnId, judgment }))
  ok(await wire(operator, 'accept', { trackId, returnId, judgment: { ...judgment, outcome: 'accepted' }, corrects: rejected.eventId }))
  m.change({ state: 'idle' })
  await delay(80)
  assert.equal(m.packets.length, 3)
  assert.equal(sessions.length, 1)
  ok(await wire(fm, 'tell', tell))
  const next = await eventually(() => sessions[1]?.packets[0])
  assert.deepEqual(next.items.map(i => i._tag).sort(), ['Brief', 'Tell'])
  assert.equal(m.releases, 1)
  denied(await wire(m.actor, 'report', { trackId, report }), 'STALE_BINDING')
  assert.equal((await view()).now[0].generation, 2)
})

test('a steer never leaks into an unrelated run; only an explicit retry can retarget it', async t => {
  const { wire, sessions, view, fm } = await lab(t)
  ok(await wire(fm, 'assignment.dispatch', dispatch))
  const m = sessions[0]
  ok(await wire(m.actor, 'mailbox.ack', ack(m.packets[0])))
  const first = ok(await wire(fm, 'tell', { ...tell, mode: 'steer' }))
  m.change({ state: 'busy', turn: 'later' })
  const stale = await eventually(async () => (await view()).deliveries.find(b => b.items.includes(first.item)))
  assert.equal(stale.status, 'rejected')
  assert.match(stale.reason, /matching active turn/)
  assert.equal(m.packets.length, 1)
  ok(await wire(fm, 'mailbox.retry', { batchId: stale.batchId, basis: 'still urgent for current run' }))
  const once = await eventually(() => m.packets[1])
  assert.equal(once.turn, 'later')
  assert.deepEqual(ack(once).items, [first.item])
  m.change({ state: 'idle' })
})

test('an uncertain host stays fenced, and an obsolete wake cannot trigger a prepared lazy handover', async t => {
  const { wire, sessions, view, fm, hooks } = await lab(t)
  ok(await wire(fm, 'assignment.dispatch', dispatch))
  const m = sessions[0]
  ok(await wire(m.actor, 'mailbox.ack', ack(m.packets[0])))
  m.change({ state: 'unknown', reason: 'lost observation' })
  await eventually(async () => (await view()).inbox.some(i => i.kind === 'Notice'))
  denied(await wire(fm, 'assignment.revoke', { trackId, expectedGeneration: 1, reason: 'stop' }), 'PRESENCE_UNKNOWN')
  assert.equal(m.releases, 0)
  const { eventId } = ok(await wire(m.actor, 'report', { trackId, report }))
  const { returnId } = ok(await wire(m.actor, 'return', { trackId, message: 'work', reportEventId: eventId }))
  m.signal({ pressure: true })
  const gate = Promise.withResolvers()
  hooks.prepare = () => gate.promise
  m.change({ state: 'idle' })
  const result = ok(await wire(fm, 'accept', { trackId, returnId, judgment }))
  await eventually(() => sessions.length === 2)
  ok(await wire(fm, 'accept', { trackId, returnId, judgment: { ...judgment, outcome: 'accepted' }, corrects: result.eventId }))
  gate.resolve()
  await eventually(() => sessions[1].releases === 1)
  assert.equal((await view()).now[0].generation, 1)
  assert.equal(m.releases, 0)
  assert.equal(sessions[1].packets.length, 0)
})

test('managed ↔ companion preserves unread; suspend resumes exactly, phase and pressure rotate only on demand; failed cleanup retry', async t => {
  const { wire, sessions, fm, view, attach, hooks } = await lab(t)
  ok(await wire(fm, 'assignment.dispatch', dispatch))
  const original = sessions[0]
  const ext = await attach(fm, 1)
  assert.equal(original.releases, 1)
  const fresh = ok(await wire(ext, 'mailbox.pull'))
  assert.ok(fresh.queue.find(i => i.id === original.packets[0].items[0].id))
  ok(await wire(ext, 'mailbox.ack', ack({ items: fresh.queue })))
  ok(await wire(fm, 'tell', tell))
  await delay(40)
  assert.equal(sessions.length, 1)
  ok(await wire(fm, 'assignment.handover', { ...handover, expectedGeneration: 2 }))
  denied(await wire(ext, 'mailbox.pull'), 'STALE_BINDING')
  const m = sessions[1]
  assert.equal(m.packets[0].items.length, 2)
  ok(await wire(m.actor, 'mailbox.ack', ack(m.packets[0])))
  ok(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 3 }))
  denied(await wire(m.actor, 'report', { trackId, report }), 'STALE_BINDING')
  ok(await wire(fm, 'tell', tell))
  await eventually(() => sessions[2]?.packets.length)
  const resumed = sessions[2]
  assert.equal(resumed.intent.resumeHandle, m.evidence.resumeHandle)
  assert.equal(resumed.intent.generation, 3)
  ok(await wire(resumed.actor, 'mailbox.ack', ack(resumed.packets[0])))
  ok(await wire(resumed.actor, 'phase.close', { trackId, summary: 'done', review: { _tag: 'None' }, evidence: 'log', cleanup: 'clear' }))
  await delay(50)
  assert.equal(sessions.length, 3)
  ok(await wire(fm, 'tell', tell))
  await eventually(() => sessions[3]?.packets.length)
  sessions[3].signal({ pressure: true })
  await delay(45)
  assert.equal(sessions.length, 4)
  ok(await wire(fm, 'tell', tell))
  await eventually(() => sessions[4]?.packets.length)
  assert.equal(sessions[4].intent.generation, 5)
  hooks.release = () => { throw new Error('still owned') }
  const retired = ok(await wire(fm, 'track.retire', { trackId, reason: 'cancelled', review: { _tag: 'None' }, remaining: { _tag: 'NoneRemaining' } }))
  assert.equal(retired.followUp.status, 'repair')
  assert.equal((await view()).now.length, 0)
  const preview = ok(await wire(fm, 'retire.preview', { trackId }))
  assert.match(preview.cleanup[0].reason, /still owned/)
  const resourceId = preview.cleanup[0].resourceId
  denied(await wire(fm, 'assignment.cleanup', { trackId, resourceId: 'arbitrary' }), 'NO_RESIDUAL')
  hooks.release = undefined
  ok(await wire(fm, 'assignment.cleanup', { trackId, resourceId }))
  assert.equal(sessions[4].releases, 2)
  assert.deepEqual((await view()).cleanup, [])
})

test('Workspaces.close converges in-flight prepare and still unlocks sibling workspace locks if one release throws', async t => {
  const { wire, operator, sessions, hooks, fm, base, runtime, socketPath } = await lab(t)
  const secondRoot = join(base, 'second')
  mkdirSync(secondRoot)
  ok(await wire(operator, 'workspace.init', { name: 'second' }, { workspace: secondRoot }))
  ok(await wire(operator, 'track.open', track, { workspace: secondRoot }))
  ok(await wire(operator, 'assignment.dispatch', dispatch, { workspace: secondRoot }))
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  hooks.prepare = async () => { started.resolve(); await gate.promise }
  const inFlight = wire(fm, 'assignment.dispatch', dispatch)
  try {
    await started.promise
    const probe = new Workspaces(runtime, digest(readFileSync(operator.file, 'utf8')), socketPath)
    t.after(() => probe.close())
    await assert.rejects(
      probe.call({ workspace: secondRoot, command: { verb: 'view' } }, { caller: digest(readFileSync(operator.file, 'utf8')), generation: undefined }),
      err => err?.code === 'LOCKED',
    )
  } finally {
    gate.resolve()
    hooks.prepare = undefined
  }
  ok(await inFlight)
  assert.ok(sessions.length >= 2)
  // Close a multi-workspace manager where one session release throws and one prepare is in-flight; sibling locks must still close.
  const altDir = join(base, 'ws-a')
  const altDir2 = join(base, 'ws-b')
  mkdirSync(altDir)
  mkdirSync(altDir2)
  const opHash = digest(readFileSync(operator.file, 'utf8'))
  const slowGate = Promise.withResolvers()
  const slowStarted = Promise.withResolvers()
  let prepareCalls = 0
  const flakyDriver = {
    mode: 'managed', resolve: ({ host, model }) => ({ host, model }),
    async prepare(intent) {
      prepareCalls++
      if (prepareCalls === 2) { slowStarted.resolve(); await slowGate.promise }
      return {
        evidence: { ...intent, resumeHandle: `h-${intent.resourceId}`, claim: (prepareCalls === 1 ? 'a' : 'b').repeat(64) },
        observe: () => ({ state: 'idle' }),
        deliver: async () => ({ status: 'accepted' }),
        release: async () => { if (intent.trackId === track.trackId) throw new Error('release boom') },
      }
    },
  }
  const mgr = new Workspaces(runtime, opHash, socketPath, () => flakyDriver)
  const auth = { caller: opHash, generation: undefined }
  await mgr.call({ workspace: altDir, opId: 'init-a', command: { verb: 'workspace.init', name: 'wsa' } }, auth)
  await mgr.call({ workspace: altDir2, opId: 'init-b', command: { verb: 'workspace.init', name: 'wsb' } }, auth)
  await mgr.call({ workspace: altDir, opId: 'open-a', command: { verb: 'track.open', ...track } }, auth)
  await mgr.call({ workspace: altDir, opId: 'disp-a', command: { verb: 'assignment.dispatch', ...dispatch } }, auth)
  await mgr.call({ workspace: altDir2, opId: 'open-b', command: { verb: 'track.open', ...track, trackId: 'other' } }, auth)
  const pendingDisp = mgr.call({ workspace: altDir2, opId: 'disp-b', command: { verb: 'assignment.dispatch', ...dispatch, trackId: 'other' } }, auth)
  await slowStarted.promise
  let closed = false
  const closing = mgr.close().then(() => { closed = true })
  await delay(30)
  assert.equal(closed, false, 'close() must wait for in-flight prepare to converge')
  slowGate.resolve()
  await Promise.allSettled([pendingDisp, closing])
  assert.equal(closed, true)
  // Both workspaces must now be unlocked and openable by a fresh manager despite release boom.
  const verifyMgr = new Workspaces(runtime, opHash, socketPath)
  try {
    assert.equal((await verifyMgr.call({ workspace: altDir, command: { verb: 'view' } }, auth)).state, 'read')
    assert.equal((await verifyMgr.call({ workspace: altDir2, command: { verb: 'view' } }, auth)).state, 'read')
  } finally { await verifyMgr.close() }
})
