import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { denied, ok, rig, trackId } from './rig.mjs'

test('isolated SDK → real tool → Wire round trip; SIGKILL after admission leaves a durable reconciliation gap, not a new turn', async t => {
  let cleanup
  const r = rig({ after(fn) { cleanup = fn } })
  const { wire, operator, runtime } = r
  const agentDir = join(runtime, 'pi')
  mkdirSync(runtime, { mode: 0o700 })
  mkdirSync(agentDir, { mode: 0o700 })
  writeFileSync(join(runtime, 'managed.json'), JSON.stringify({ mate: 'test',
    presets: [{ name: 'test', host: 'pi', model: 'openai/gpt-4.1' }] }), { mode: 0o600 })
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'offline-only' } }), { mode: 0o600 })
  const records = join(runtime, 'turns')
  const turns = () => existsSync(records) ? readFileSync(records, 'utf8').trim().split('\n').map(row => JSON.parse(row)) : []
  const view = async () => ok(await wire(operator, 'view'))
  let child, errors = ''
  async function until(fn) {
    for (let i = 0; i < 200; i++) {
      assert.equal(child.exitCode, null, errors)
      if (await fn()) return
      await delay(20)
    }
    assert.fail(`timeout: ${errors}; turns=${JSON.stringify(turns())}`)
  }
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('./offline-daemon.mjs', import.meta.url))], {
      env: { TMPDIR: runtime, HOME: runtime, ANCHOR_RUNTIME: runtime, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
      cwd: r.base, stdio: ['ignore', 'ignore', 'pipe'],
    })
    child.stderr.on('data', text => { errors += text })
    await until(async () => {
      try { return (await r.raw(null, undefined, '/v1/status')).result.pid === child.pid } catch { return false }
    })
  }
  async function stop(signal) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, 'exit')
    child.kill(signal)
    await exit
  }
  t.after(async () => { await stop('SIGKILL'); await cleanup() })
  await start()
  ok(await wire(operator, 'workspace.init', { name: 'lab' }))
  const fm = await r.lease()
  ok(await wire(fm, 'track.open', { trackId, title: 'Demo', status: 'active', lifetime: 'standing' }))
  denied(await wire(fm, 'assignment.dispatch', { trackId, host: 'another' }), 'PRESET_CONFLICT')
  const assignment = ok(await r.cli(fm, 'assignment.dispatch', { trackId }, { op: 'launch' }))
  assert.equal(assignment.followUp.status, 'ready', JSON.stringify(assignment))
  await until(async () => turns().length >= 2 && (await view()).now[0].progress?.report.message === 'From Pi SDK')
  const first = await view()
  assert.equal(first.deliveries[0].status, 'accepted')
  assert.equal(first.deliveries[0].items[0], assignment.briefId)
  assert.equal(first.now[0].assignment.preset, 'test')
  await stop('SIGKILL')
  await start()
  const next = await r.lease(1)
  const stale = await view()
  assert.equal(stale.deliveries[0].reconcile, true)
  assert.equal(stale.now[0].connection, 'rebind-required')
  assert.equal(stale.inbox.length, 1)
  assert.equal(stale.inbox[0].detail.notice.kind, 'contact-lost')
  assert.equal(stale.inbox[0].detail.authority, 'Context-Only')
  assert.equal(ok(await wire(fm, 'operation.get', { id: 'launch' })).committed, true)
  const resumed = ok(await wire(next, 'assignment.resume', { trackId, expectedGeneration: 1, basis: 'previous process exited' }))
  assert.equal(resumed.resumed, true)
  await delay(100)
  assert.equal(turns().length, 2)
  ok(await wire(next, 'tell', { trackId, mode: 'queue', envelope: { agentContent: { form: 'Fact', text: 'A new input' } } }))
  await until(async () => turns().length === 4 && (await view()).deliveries.length === 2)
  const history = ok(await wire(next, 'history', { trackId }))
  assert.equal(history.filter(e => e.fact._tag === 'Reported').length, 2)
  assert.equal(history.filter(e => e.fact._tag === 'Dispatched').length, 1)
  assert.doesNotMatch(JSON.stringify(history), /offline-only|resumeHandle|\.jsonl|claim/)
  await stop('SIGTERM')
  assert.equal(child.exitCode, 0, errors)
  assert.equal(existsSync(r.socketPath), false)
})
