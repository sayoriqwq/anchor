// Deterministic clock + in-memory port only; filesystem, isolation and transaction claims live in wire.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { authority, contactWindow, presence } from '../dist/core/authority.js'
import { commit, query } from '../dist/core/protocol.js'
import { companion } from '../dist/core/transport.js'
import { Call, decode } from '../dist/wire/schema.js'
import { approval, question, report, trackId } from './rig.mjs'

function fixture() {
  const tables = new Map()
  const events = []
  const rows = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    return tables.get(name)
  }
  let seq = 0
  let reads = 0
  const db = {
    get: (name, id) => rows(name).get(id), all: name => [...rows(name).values()],
    put: (name, id, row) => rows(name).set(id, row), remove: (name, id) => rows(name).delete(id),
    append: event => events.push(event), history: () => events, receipt: id => rows('ops').get(id),
    remember: (id, result) => rows('ops').set(id, result),
  }
  const local = companion(db)
  const root = '1'.repeat(64)
  const mate = '2'.repeat(64)
  const operator = '3'.repeat(64)
  const scope = { db, operator, daemonId: 'current', endpoint: '/private/fake', now: 1000,
    id: () => `id-${++seq}`, config: { workspace: 'alpha', nudge: 'on', returns: 'user' },
    companion: local, mailbox: { ...local, letters(id) { reads++; return local.letters(id) } } }
  function write(caller, verb, fields) {
    const input = decode(Call)({ opId: scope.id(), workspace: 'alpha', command: { verb, ...fields } })
    return commit({ ...scope, caller, generation: 1 }, input, '0'.repeat(64)).result
  }
  const lease = { host: 'fake', holder: 'one', session: 'example' }
  write(operator, 'lease.acquire', { ...lease, claim: root })
  write(root, 'track.open', { trackId, lifetime: 'standing', status: 'active', title: 'Test' })
  const { echo } = write(root, 'assignment.attach', { trackId, claim: mate, model: 'm', host: 'app', expectedGeneration: 0 })
  write(mate, 'assignment.confirm', { echo, resumeHandle: 'ref' })
  return { db, scope, root, mate, operator, lease, write, reads: () => reads }
}

test('clock port: expiry fences all lease activity without auto-acquiring, timing out a companion does not replace it', () => {
  const { db, scope, root, mate, operator, lease, write } = fixture()
  write(mate, 'heartbeat', { seq: 1, state: 'busy' })
  scope.now += contactWindow + 1
  assert.equal(presence(scope, db.get('bindings', trackId)).state, 'unknown')
  assert.equal(authority({ ...scope, caller: mate, generation: 1 }).role, 'mate')
  assert.throws(() => write(root, 'heartbeat', { seq: 1, state: 'idle' }), /STALE_LEASE/)
  assert.throws(() => write(root, 'nudge.collect', {}), /STALE_LEASE/)
  assert.equal(write(operator, 'lease.acquire', { ...lease, claim: '4'.repeat(64) }).role, 'observer')
  assert.equal(write(operator, 'lease.acquire', { ...lease, claim: '5'.repeat(64), takeover: 1 }).generation, 2)
  assert.equal(db.get('assignments', trackId).generation, 1)
})

test('companion port: zero active delivery for silent and user-facing facts, only explicit pull reads mail', () => {
  const { scope, root, mate, operator, write, reads } = fixture()
  const { eventId } = write(mate, 'report', { trackId, report })
  write(mate, 'return', { trackId, reportEventId: eventId, message: 'review' })
  write(mate, 'pending.open', { trackId, question: { ...question, target: 'user' } })
  write(operator, 'approval.grant', { trackId, approval })
  assert.equal(write(root, 'nudge.collect', {}).batch, null)
  scope.now += 200
  assert.equal(write(root, 'nudge.collect', {}).batch.keys.length, 2)
  assert.equal(query({ ...scope, caller: root, generation: 1 }, { verb: 'mailbox.pull' }).queue.length, 0)
  assert.equal(reads(), 0)
  const pull = () => query({ ...scope, caller: mate, generation: 1 }, { verb: 'mailbox.pull' })
  const first = pull()
  assert.deepEqual(first, pull())
  assert.equal(reads(), 2)
  assert.equal(first.queue.length, 1)
  assert.equal(first.queue[0]._tag, 'Brief')
})
