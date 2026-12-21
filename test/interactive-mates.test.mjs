// Real Wire, SQLite, policy, Pi tool descriptors and terminal adapter; only Herdr and the interactive UI are substitutes.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { http } from '../dist/daemon/http.js'
import { Workspaces } from '../dist/daemon/workspaces.js'
import { configured, interactiveEnabled } from '../dist/managed/drivers.js'
import { tools } from '../dist/client/tools.js'
import { saveGlobalConfig } from '../dist/surface/config.js'
import { openStation } from '../dist/surface/launch.js'
import anchor from '../dist/pi/index.js'
import { denied, ok, rig, trackId, report, judgment, question } from './rig.mjs'
import { terminal } from './terminal.mjs'

const profiles = { neon: { host: 'agy', model: 'gemini-neon', mode: 'interactive', effort: 'xhigh' },
  astra: { host: 'pi', model: 'openai/gpt-6.3-astra', mode: 'interactive', thinking: 'max' },
  'gpt-astra': { host: 'pi', model: 'openai/gpt-6.3-astra', mode: 'interactive', thinking: 'high' } }
const track = { trackId, title: '中文 (x)\n2) `do not run`', status: 'active', lifetime: 'standing' }
const cfg = { presets: profiles, roles: { mate: 'neon' }, workspaces: {}, surface: { terminal: 'herdr' } }
const resume = { trackId, expectedGeneration: 1, basis: 'checked' }
async function until(read) {
  for (let n = 0; n < 150; n++) { const value = await read(); if (value) return value; await delay(20) }
  assert.fail('expected an asynchronous receipt')
}
async function lab(t) {
  let cleanup
  const r = rig({ after: f => { cleanup = f } })
  process.env.ANCHOR_CONFIG_DIR = join(r.base, 'config')
  saveGlobalConfig(cfg)
  const port = terminal()
  mkdirSync(r.runtime, { mode: 0o700 })
  const operator = r.key()
  r.operator.file = operator.file
  let server, ws
  async function open() {
    ws = new Workspaces(r.runtime, operator.claim, r.socketPath, configured(r.runtime, () => port.surface))
    server = http(ws)
    server.listen(r.socketPath); await once(server, 'listening')
  }
  async function close() {
    for (const tab of port.tabs) await tab.shutdown?.()
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await ws.close()
  }
  await open()
  t.after(async () => { await close(); delete process.env.ANCHOR_CONFIG_DIR; await cleanup() })
  ok(await r.wire(operator, 'workspace.init', { name: 'isolated' }))
  const fm = await r.lease()
  ok(await r.wire(fm, 'track.open', track))
  const access = { socketPath: r.socketPath, secret: readFileSync(fm.file, 'utf8'), generation: String(fm.generation) }
  const tool = async (name, args) => ok((await tools('firstmate', () => ({ workspace: r.root, access }))
    .find(tool => tool.name === `anchor_assignment_${name}`).execute('id', args)).details)
  const view = async () => ok(await r.wire(operator, 'view'))
  const mate = () => ({ file: port.tabs.at(-1).env.ANCHOR_AUTH_FILE, generation: Number(port.tabs.at(-1).env.ANCHOR_GENERATION) })
  const tell = () => r.wire(fm, 'tell', { trackId, mode: 'queue', envelope: { agentContent: { text: '检查', form: 'Fact' } } })
  return { ...r, fm, tool, port, view, mate, tell, tryStop: () => ws.tryStop(), async restart() { await close(); await open() } }
}
function piReady(t, host) {
  if (host !== 'pi') return
  const handlers = {}, original = { ...process.env }
  Object.assign(process.env, t.env)
  try {
    const active = [], entries = [], commands = new Set()
    const ctx = { hasUI: false, cwd: t.env.ANCHOR_WORKSPACE, isIdle: () => true,
      model: { provider: 'openai', id: 'gpt-6.3-astra' }, sessionManager: { getSessionFile: () => t.env.ANCHOR_SESSION_FILE,
        getEntries: () => entries, getSessionId: () => t.env.ANCHOR_RESOURCE } }
    anchor({ on: (name, handler) => { handlers[name] = handler }, registerTool() {}, registerCommand: name => commands.add(name),
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
      getActiveTools: () => active, setActiveTools: list => active.splice(0, active.length, ...list),
      getThinkingLevel: () => t.argv[t.argv.indexOf('--thinking') + 1] })
    Object.assign(t, { active, commands, entries, handlers, shutdown: () => handlers.session_shutdown({}, ctx) })
    return handlers.session_start({}, ctx)
  } finally {
    for (const key in t.env) if (key in original) process.env[key] = original[key]; else delete process.env[key]
  }
}

test('managed terminal: no precommit success, cleanup on missing Pi proof or Fish startup failure; repair after commit', async t => {
  const { port, view, tool, runtime, wire, operator } = await lab(t)
  port.failStart = true
  await assert.rejects(tool('dispatch', { trackId, preset: 'neon' }), /NOT_READY/)
  port.failStart = false
  port.wrongArgv = true
  await assert.rejects(tool('dispatch', { trackId, preset: 'neon' }), /NOT_READY/)
  port.wrongArgv = false
  await assert.rejects(tool('dispatch', { trackId, preset: 'astra' }), /NOT_READY/)
  assert.deepEqual(readdirSync(join(runtime, 'keys')), [])
  assert.equal(port.panes.length, 0)
  assert.equal((await view()).now[0].assignment, null)
  assert.equal(ok(await wire(operator, 'history', { trackId })).length, 1)
  port.onReady = async () => { assert.equal((await view()).now[0].assignment, null) }
  port.failPrompt = true
  const committed = await tool('dispatch', { trackId, preset: 'neon', opId: 'once' })
  assert.equal(committed.followUp.status, 'repair')
  assert.equal((await view()).deliveries[0].reconcile, true)
  await tool('dispatch', { trackId, preset: 'neon', opId: 'once' })
  assert.equal(port.tabs.length, 4)
  assert.equal(port.panes.length, 1)
})

test('AGY tool dispatch, registration via Wire, callbacks, busy fence, exact resume, Pi handover, key and tab release', async t => {
  const { port, view, mate, wire, tool, fm, tell, root, runtime, socketPath } = await lab(t)
  const first = await tool('dispatch', { trackId, preset: 'neon' })
  assert.equal(first.assignment.mode, 'managed')
  assert.equal(first.assignment.launchMode, 'interactive')
  assert.deepEqual(port.tabs[0].argv, ['--model', 'gemini-neon', '--effort', 'xhigh'])
  assert.equal(port.agents[0].display_agent, 'sample / mate')
  const m = mate()
  assert.equal(statSync(m.file).mode & 0o777, 0o600)
  const ack = async tag => {
    const batch = await until(async () => (await view()).deliveries.find(d => d.status === 'accepted'))
    const { items } = ok(await wire(mate(), 'mailbox.review', { batchId: batch.batchId }))
    assert.ok(items.some(i => i._tag === tag))
    assert.ok(port.prompts.at(-1).includes(batch.batchId))
    ok(await wire(mate(), 'mailbox.ack', { items: items.map(i => i.id) }))
  }
  await ack('Brief')
  const env = { PATH: process.env.PATH, HOME: root, ANCHOR_RUNTIME: runtime, ANCHOR_AUTH_FILE: m.file, ANCHOR_GENERATION: '1' }
  const cli = async args => JSON.parse((await promisify(execFile)(process.execPath, ['bin/anchor', '-w', root, ...args], { env })).stdout)
  assert.equal(ok(await cli(['session', 'set', trackId, '--conversation', 'conv-1'])).conversationId, 'conv-1')
  assert.equal(ok(await cli(['session', 'get', trackId])).conversationId, 'conv-1')
  denied(await wire(m, 'session.set', { trackId, conversation: 'conv-2' }), 'SESSION_MISMATCH')
  ok(await tell()); await ack('Tell')
  const { pendingId } = ok(await wire(m, 'pending.open', { trackId, question }))
  ok(await wire(fm, 'pending.resolve', { trackId, pendingId, resolution: 'do it' })); await ack('PendingResolved')
  const { eventId } = ok(await wire(m, 'report', { trackId, report }))
  const { returnId } = ok(await wire(m, 'return', { trackId, reportEventId: eventId, message: 'result' }))
  ok(await wire(fm, 'accept', { trackId, returnId, judgment })); await ack('ReturnRejected')
  port.agents[0].agent_status = 'working'
  denied(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 1 }), 'MANAGED_BUSY')
  await assert.rejects(tool('resume', resume), /ALREADY_RUNNING/)
  assert.equal(port.tabs.length, 1)
  port.agents[0].agent_status = 'idle'
  ok(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 1 }))
  assert.equal(existsSync(m.file), false)
  await assert.rejects(tool('resume', { ...resume, conversation: 'conv-wrong' }), /SESSION_MISMATCH/)
  const races = await Promise.allSettled([tool('resume', resume), tool('resume', resume)])
  assert.equal(races.filter(x => x.status === 'fulfilled').length, 1)
  assert.deepEqual(port.tabs[1].argv.slice(-2), ['--conversation', 'conv-1'])
  assert.equal(port.prompts.length, 4)
  port.onReady = piReady
  const handover = await tool('handover_managed', { trackId, mode: 'managed', preset: 'astra', expectedGeneration: 1, takeoverBasis: 'switch' })
  assert.equal(handover.assignment.generation, 2)
  await ack('Brief')
  assert.equal(port.panes.length, 1)
  assert.ok(port.tabs[2].argv.includes('--session'))
  assert.equal(port.tabs[2].env.ANCHOR_OPERATOR_FILE, '')
  await assert.rejects(tool('resume', resume), /STALE_BINDING/)
  const file = port.tabs[2].env.ANCHOR_SESSION_FILE
  ok(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 2 }))
  await tool('resume', { ...resume, expectedGeneration: 2 })
  assert.equal(port.tabs[3].env.ANCHOR_SESSION_FILE, file)
  ok(await wire(fm, 'assignment.revoke', { trackId, expectedGeneration: 2, reason: 'end' }))
  assert.equal(port.panes.length, 0)
  assert.deepEqual(readdirSync(join(runtime, 'keys')), [])
  assert.ok(existsSync(file) && socketPath)
  assert.ok(!port.calls.some(args => args.includes('run') || args.includes('--focus') || args.includes('--dangerously-skip-permissions')))
})

test('real Astra high preset → Max via Pi tool and CLI; AGY effort override, profile fence, same-station refresh', async t => {
  const { port, view, tool, wire, mate, fm, root, runtime } = await lab(t)
  port.onReady = piReady
  const cmd = async (...args) => {
    const env = { PATH: process.env.PATH, HOME: root, ANCHOR_RUNTIME: runtime, ANCHOR_AUTH_FILE: fm.file, ANCHOR_GENERATION: '1', PI_OFFLINE: '1' }
    const result = await promisify(execFile)(process.execPath, ['bin/anchor', '-w', root, '--json', ...args], { env }).catch(e => e)
    return JSON.parse(result.stdout)
  }
  const astra = { trackId, preset: 'gpt-astra', thinking: 'max' }
  await assert.rejects(tool('dispatch', { ...astra, host: 'agy' }), /PRESET_CONFLICT/)
  await assert.rejects(tool('dispatch', { ...astra, effort: 'max' }), /PRESET_CONFLICT/)
  assert.equal(port.tabs.length, 0)
  const launch = await tool('dispatch', astra)
  assert.equal(launch.assignment.thinking, 'max')
  const pi = port.tabs[0]
  assert.deepEqual(pi.argv.slice(-4), ['--model', 'openai/gpt-6.3-astra', '--thinking', 'max'])
  await until(() => pi.active.includes('anchor_report'))
  assert.ok(pi.commands.has('branch') && pi.commands.has('crew') && !pi.active.includes('anchor_tell'))
  assert.equal(pi.entries.find(e => e.customType === 'anchor.focus').data.topic, track.title)
  assert.match(pi.handlers.before_agent_start({ systemPrompt: 'base' }).systemPrompt, /North@3581870.*sole Mate/s)
  ok(await cmd('suspend', trackId, '--expected-gen', '1'))
  denied(await cmd('resume', trackId, '--expected-gen', '1', '--thinking', 'high'), 'PRESET_CONFLICT')
  const resumed = ok(await cmd('resume', trackId, '--expected-gen', '1'))
  assert.equal(resumed.assignment.thinking, 'max')
  assert.equal(port.tabs.at(-1).env.ANCHOR_SESSION_FILE, pi.env.ANCHOR_SESSION_FILE)
  const agy = await tool('handover_managed', { trackId, preset: 'neon', effort: 'high', mode: 'managed', expectedGeneration: 1, takeoverBasis: 'explicit effort' })
  assert.equal(agy.assignment.effort, 'high')
  assert.deepEqual(port.tabs.at(-1).argv.slice(-2), ['--effort', 'high'])
  denied(await cmd('suspend', trackId, '--expected-gen', '2'), 'NO_SESSION_REFERENCE')
  ok(await wire(mate(), 'session.set', { trackId, conversation: 'effort-high' }))
  ok(await cmd('suspend', trackId, '--expected-gen', '2'))
  denied(await cmd('resume', trackId, '--expected-gen', '2', '--effort', 'xhigh'), 'PRESET_CONFLICT')
  const switched = ok(await cmd('handover', trackId, '--preset', 'gpt-astra', '--thinking', 'max', '--expected-gen', '2', '--basis', 'Astra Max'))
  assert.equal(switched.assignment.thinking, 'max')
  const self = mate()
  denied(await wire(fm, 'assignment.refresh', { trackId, expectedGeneration: 3 }), 'FORBIDDEN')
  const fresh = ok(await wire(self, 'assignment.refresh', { trackId, expectedGeneration: 3 }))
  assert.equal(fresh.assignment.generation, 4)
  assert.equal((await view()).now[0].assignment.thinking, 'max')
  assert.equal(port.panes.length, 1)
  assert.notEqual(port.tabs.at(-1).env.ANCHOR_SESSION_FILE, port.tabs.at(-2).env.ANCHOR_SESSION_FILE)
  const other = 'cli-max'
  ok(await wire(fm, 'track.open', { ...track, trackId: other }))
  const cliLaunch = ok(await cmd('dispatch', other, '--preset', 'gpt-astra', '--thinking', 'max'))
  assert.equal(cliLaunch.assignment.thinking, 'max')
  assert.equal(port.tabs.at(-1).argv.at(-1), 'max')
})

test('bare open and resume dry-run reject changing the original effort or launch mode before sending work', async t => {
  const { root, runtime, tool, operator, port } = await lab(t)
  copyFileSync(operator.file, join(runtime, 'operator.key'))
  await tool('dispatch', { trackId, preset: 'neon', effort: 'high' })
  const cmd = async (...args) => {
    const env = { PATH: process.env.PATH, HOME: root, ANCHOR_RUNTIME: runtime, PI_OFFLINE: '1' }
    const result = await promisify(execFile)(process.execPath, ['bin/anchor', '-w', root, '--operator', '--json', '--dry-run', ...args], { env }).catch(e => e)
    return JSON.parse(result.stdout)
  }
  for (const prefix of [['--track', trackId], ['resume', trackId]]) {
    denied(await cmd(...prefix, '--headless'), 'PRESET_CONFLICT')
    denied(await cmd(...prefix, '--effort', 'max'), 'PRESET_CONFLICT')
    const compatible = await cmd(...prefix, '--interactive', '--effort', 'high')
    assert.ok(compatible.dryRun || compatible.ok)
  }
  assert.equal(port.tabs.length, 1)
  assert.equal(port.prompts.length, 1)
})

test('interactive opt-in is independent from headless SDK networking; explicit off and offline always win', () => {
  const live = { ANCHOR_LIVE: '1' } // pure policy input; no env mutation or live process
  assert.equal(interactiveEnabled(cfg, live), true)
  assert.equal(interactiveEnabled({ ...cfg, allowModelNetwork: false }, live), false)
  assert.equal(interactiveEnabled({ ...cfg, surface: { terminal: 'none' } }, live), false)
  assert.equal(interactiveEnabled(cfg, { ...live, PI_OFFLINE: '1' }), false)
  assert.equal(interactiveEnabled(cfg, { ANCHOR_LIVE: '0' }), false)
})

test('interactive phase boundary rotates only for new idle work, fences busy/disabled, retains cleanup failure for explicit retry', async t => {
  const { port, view, tool, wire, fm, mate, tell } = await lab(t)
  await tool('dispatch', { trackId })
  const first = mate()
  const ids = ok(await wire(first, 'mailbox.pull')).queue.map(i => i.id)
  ok(await wire(first, 'mailbox.ack', { items: ids }))
  ok(await wire(first, 'phase.close', { trackId, summary: 'phase', review: { _tag: 'None' }, evidence: 'tests', cleanup: 'ok' }))
  assert.equal(port.tabs.length, 1)
  port.agents[0].agent_status = 'working'
  ok(await tell()); await delay(60)
  assert.equal(port.prompts.length, 1)
  denied(await wire(fm, 'assignment.handover', { mode: 'managed', trackId, expectedGeneration: 1, preset: 'neon', takeoverBasis: 'manual' }), 'MANAGED_BUSY')
  port.agents[0].agent_status = 'idle'
  ok(await tell())
  await until(() => port.prompts.length === 2)
  assert.equal(port.tabs.length, 2)
  assert.equal(existsSync(first.file), false)
  assert.equal((await view()).now[0].generation, 2)
  const queue = ok(await wire(mate(), 'mailbox.pull')).queue
  assert.deepEqual(queue.map(i => i._tag).sort(), ['Brief', 'Tell', 'Tell'])
  ok(await wire(mate(), 'mailbox.ack', { items: queue.map(i => i.id) }))
  saveGlobalConfig({ ...cfg, surface: { terminal: 'none' } })
  const calls = port.calls.length
  denied(await wire(fm, 'assignment.suspend', { trackId, expectedGeneration: 2 }), 'PRESENCE_UNKNOWN')
  assert.equal(port.calls.length, calls)
  saveGlobalConfig(cfg)
  const file = mate().file
  port.failClose = true
  const retired = ok(await wire(fm, 'track.retire', { trackId, reason: 'finished', review: { _tag: 'None' }, remaining: { _tag: 'NoneRemaining' } }))
  assert.equal(retired.followUp.status, 'repair')
  const [{ resourceId }] = (await view()).cleanup
  assert.equal(existsSync(file), true)
  port.failClose = false
  ok(await wire(fm, 'assignment.cleanup', { trackId, resourceId }))
  assert.equal((await view()).cleanup.length, 0)
  assert.equal(existsSync(file), false)
  assert.equal(port.panes.length, 0)
})

test('Herdr blocked is actionable once per episode, never permission to send or close; queue resumes at idle', async t => {
  const { port, tool, tell, mate, wire, view, fm } = await lab(t)
  await tool('dispatch', { trackId })
  const agent = port.agents[0]
  const alerts = async () => (await view()).inbox.map(i => i.detail.notice).filter(n => n?.kind === 'host-blocked')
  const observed = state => until(async () => (await view()).now[0].presence.state === state)
  agent.agent_status = 'working'
  ok(await tell()); await observed('busy')
  assert.deepEqual(await alerts(), [])
  agent.agent_status = 'blocked'; agent.interactive_ready = false
  ok(await tell()); await observed('blocked')
  const [alert] = await alerts()
  assert.match(alert.summary, /sample.*(review|inspect)/i)
  assert.match(alert.evidence, /t1/)
  const stop = () => wire(fm, 'assignment.revoke', { trackId, reason: 'stop', expectedGeneration: 1 })
  denied(await stop(), 'MANAGED_BUSY')
  assert.equal((await alerts()).length, 1)
  ok(await wire(fm, 'notice.ack', { noticeId: alert.noticeId }))
  denied(await stop(), 'MANAGED_BUSY')
  assert.equal((await alerts()).length, 0)
  assert.equal(port.prompts.length, 1)
  assert.equal(port.panes.length, 1)
  agent.agent_status = 'idle'; agent.interactive_ready = true
  ok(await tell()); await until(() => port.prompts.length === 2)
  assert.equal(ok(await wire(mate(), 'mailbox.pull')).queue.filter(i => i._tag === 'Tell').length, 3)
  agent.agent_status = 'blocked'
  denied(await stop(), 'MANAGED_BUSY')
  assert.notEqual((await alerts())[0].noticeId, alert.noticeId)
  assert.ok(!port.calls.some(a => a.includes('send-keys') || a.includes('--dangerously-skip-permissions')))
})

// Real execFile rejection shape and streams, never the installed Herdr binary.
async function cliFailure(code, exit = 1) {
  const body = JSON.stringify({ id: 'req-1', error: { code, message: 'fixture diagnostic' } })
  const error = await promisify(execFile)(process.execPath, ['-e',
    'console.error(process.argv[1]); process.exitCode = Number(process.argv[2])', body, String(exit)], { env: {} }).catch(e => e)
  assert.equal(error.code, exit)
  assert.equal(error.stdout, '')
  assert.equal(error.stderr.trim(), body)
  return error
}

test('Herdr prompt: only exit 1 with an unambiguous agent_blocked stderr proves zero input; preserve every other rejection', async () => {
  const port = terminal()
  const tab = await port.surface.openTab({ workspaceLabel: 'test', tabLabel: 'test', cwd: '/tmp', command: ['agy'] })
  const prompt = () => port.surface.prompt(tab, 'hello')
  const blocked = await cliFailure('agent_blocked')
  port.onPrompt = () => { throw blocked }
  assert.equal(await prompt(), 'blocked')
  const envelope = JSON.parse(blocked.stderr)
  const mixed = JSON.stringify({ ...envelope, result: { type: 'agent_prompted' } })
  const ambiguous = [
    { code: 'ETIMEDOUT' }, { killed: true }, { signal: 'SIGTERM' }, { timedOut: true },
    { stderr: '' }, { stderr: '  ' }, { stderr: '{' }, { stderr: 'null' }, { stderr: 'agent_blocked' },
    { stderr: JSON.stringify({ error: envelope.error }) }, { stderr: JSON.stringify({ id: 'x', error: { code: 'agent_blocked' } }) },
    { stderr: mixed }, { stdout: mixed }, { stdout: blocked.stderr, stderr: '' },
  ].map(fields => Object.assign(new Error('original rejection'), { code: 1, stdout: '', stderr: blocked.stderr }, fields))
  for (const error of [await cliFailure('agent_not_found'), await cliFailure('agent_blocked', 2), ...ambiguous]) {
    port.onPrompt = () => { throw error }
    await assert.rejects(prompt(), caught => caught === error, 'original execFile diagnostic must survive')
  }
  port.onPrompt = () => ({ stdout: blocked.stderr, stderr: '' }) // old, incorrect exit-0 substitute
  await assert.rejects(prompt(), /DELIVERY_UNCERTAIN/)
})

test('other Herdr exit-1 errors retain the original diagnostic and hold the ambiguous batch across the next wake', async t => {
  const { port, tool, view, tell, mate, wire } = await lab(t)
  const error = await cliFailure('agent_not_found')
  port.onPrompt = () => { throw error }
  const first = await tool('dispatch', { trackId })
  assert.equal(first.followUp.status, 'repair')
  const held = await view()
  const [batch] = held.deliveries
  assert.equal(batch.status, 'unknown')
  assert.equal(batch.reconcile, true)
  assert.equal(batch.reason, String(error))
  assert.match(first.followUp.reason, /agent_not_found/)
  assert.deepEqual(held.inbox.map(i => i.detail.notice.kind), ['repair-required'])
  port.onPrompt = undefined
  ok(await tell())
  const next = await until(async () => (await view()).deliveries.find(b => b.status === 'accepted'))
  assert.deepEqual(ok(await wire(mate(), 'mailbox.review', { batchId: next.batchId })).items.map(i => i._tag), ['Tell'])
  assert.ok((await view()).deliveries.some(b => b.batchId === batch.batchId && b.reconcile))
  assert.equal(port.prompts.length, 1)
})

test('Herdr explicitly rejects the first prompt as blocked: no phantom receipt; queue resumes once after human intervention', async t => {
  const { port, tool, tell, view, wire, mate } = await lab(t)
  port.blockPrompt = true
  const first = await tool('dispatch', { trackId })
  assert.equal(first.followUp.status, 'repair')
  const held = await view()
  assert.equal(held.now[0].presence.state, 'blocked')
  assert.deepEqual(held.inbox.map(i => i.detail.notice.kind), ['host-blocked'])
  assert.equal(held.deliveries.length, 0)
  assert.equal(ok(await wire(mate(), 'mailbox.pull')).queue.length, 0)
  port.blockPrompt = false
  port.agents[0].agent_status = 'idle'
  ok(await tell())
  await until(() => port.prompts.length)
  const mail = ok(await wire(mate(), 'mailbox.pull'))
  assert.deepEqual(mail.queue.map(i => i._tag).sort(), ['Brief', 'Tell'])
  assert.equal(port.prompts.length, 1)
})

test('startup permission dialog: no assignment, no blind close or duplicate; inspect, remove and reconcile the failed start', async t => {
  const { port, tool, view, wire, operator } = await lab(t)
  port.startBlocked = true
  await assert.rejects(tool('dispatch', { trackId }), /PREPARE_CLEANUP_REQUIRED/)
  const before = await view()
  assert.equal(before.now[0].assignment, null)
  assert.equal(before.inbox.filter(i => i.detail.notice.kind === 'host-blocked').length, 1)
  assert.equal(port.panes.length, 1)
  assert.equal(port.prompts.length, 0)
  await assert.rejects(tool('dispatch', { trackId }), /CLEANUP_REQUIRED/)
  assert.equal(port.tabs.length, 1)
  const [{ resourceId }] = before.cleanup
  const cleanup = () => wire(operator, 'assignment.cleanup', { trackId, resourceId })
  assert.equal(ok(await cleanup()).followUp.status, 'repair')
  assert.equal(port.panes.length, 1)
  port.panes.length = port.agents.length = 0
  assert.equal(ok(await cleanup()).followUp.status, 'ready')
  port.startBlocked = false
  assert.equal((await tool('dispatch', { trackId })).assignment.generation, 1)
})

test('signal stop gate refreshes instead of trusting cached idle; unresolved AGY survives even direct finalization', async t => {
  const { port, tool, tryStop, restart, view, wire, operator, mate } = await lab(t)
  await tool('dispatch', { trackId })
  const first = mate()
  const agent = port.agents[0]
  for (const state of ['working', 'blocked', 'unknown', 'idle']) {
    agent.agent_status = state
    const n = port.calls.length
    assert.equal(await tryStop(), false)
    assert.ok(port.calls.length > n)
    assert.equal(port.panes.length, 1)
  }
  assert.ok((await view()).inbox.some(i => i.detail.notice.kind === 'registration-required'))
  await restart()
  assert.equal(port.panes.length, 1)
  assert.ok(existsSync(first.file))
  assert.equal((await view()).now[0].connection, 'rebind-required')
  denied(await wire(first, 'report', { trackId, report }), 'STALE_BINDING')
  denied(await wire(operator, 'assignment.resume', resume), 'PRESENCE_UNKNOWN')
})

test('unregistered AGY idle at scope close keeps its only live conversation, not a fake resumable suspension', async t => {
  const { port, tool, restart, view, mate } = await lab(t)
  await tool('dispatch', { trackId })
  const first = mate()
  await restart()
  assert.equal(port.panes.length, 1)
  assert.ok(existsSync(first.file))
  assert.equal((await view()).now[0].connection, 'rebind-required')
})

for (const verb of ['assignment.revoke', 'track.retire']) test(`unreachable old Herdr after daemon loss: ${verb} fences authority; residual must be reconciled before replacement`, async t => {
  const { port, tool, restart, wire, operator, mate, view, key } = await lab(t)
  await tool('dispatch', { trackId })
  const first = mate()
  ok(await wire(first, 'session.set', { trackId, conversation: 'old-conv' }))
  const agent = port.agents[0]
  agent.agent_status = 'working' // emulate lost owner with old tab still live across reopen
  await restart()
  const changed = verb === 'assignment.revoke' ? { terminal: 'none' } : { terminal: 'herdr', herdrSession: 'other' }
  saveGlobalConfig({ ...cfg, surface: changed })
  const calls = port.calls.length
  denied(await wire(operator, 'assignment.resume', resume), 'PRESENCE_UNKNOWN')
  denied(await wire(operator, 'assignment.handover', { trackId, expectedGeneration: 1, takeoverBasis: 'change', mode: 'managed' }), 'PRESENCE_UNKNOWN')
  const k = key()
  const { echo } = ok(await wire(operator, 'assignment.handover', { trackId, expectedGeneration: 1, takeoverBasis: 'change', claim: k.claim, host: 'pi', model: 'mock' }))
  denied(await wire(k, 'assignment.confirm', { echo, resumeHandle: 'external' }), 'PRESENCE_UNKNOWN')
  const fields = verb === 'assignment.revoke' ? { expectedGeneration: 1 } : { review: { _tag: 'None' }, remaining: { _tag: 'NoneRemaining' } }
  const result = ok(await wire(operator, verb, { trackId, reason: 'explicit', ...fields }))
  assert.equal(result.followUp.status, 'repair')
  assert.equal(port.calls.length, calls)
  denied(await wire(first, 'report', { trackId, report }), 'STALE_BINDING')
  const [{ resourceId, reason }] = (await view()).cleanup
  assert.equal(resourceId, port.tabs[0].env.ANCHOR_RESOURCE)
  assert.match(reason, /Herdr|terminal/)
  const cleanup = () => wire(operator, 'assignment.cleanup', { trackId, resourceId })
  await restart()
  assert.equal(ok(await cleanup()).followUp.status, 'repair')
  assert.equal(port.calls.length, calls)
  if (verb === 'assignment.revoke') {
    denied(await wire(operator, 'assignment.dispatch', { trackId, expectedGeneration: 1 }), 'CLEANUP_REQUIRED')
    denied(await wire(operator, 'assignment.attach', { trackId, expectedGeneration: 1, claim: key().claim, host: 'pi', model: 'mock' }), 'CLEANUP_REQUIRED')
  }
  saveGlobalConfig(cfg)
  for (const state of ['working', 'idle']) {
    agent.agent_status = state
    assert.equal(ok(await cleanup()).followUp.status, 'repair')
    assert.equal(port.panes.length, 1)
    assert.ok(existsSync(first.file))
  }
  assert.ok(!port.calls.some(a => a[1] === 'close'))
  port.panes.length = port.agents.length = 0
  assert.equal(ok(await cleanup()).followUp.status, 'ready')
  assert.deepEqual((await view()).cleanup, [])
  assert.equal(existsSync(first.file), false)
  if (verb === 'assignment.revoke') assert.equal(ok(await wire(operator, 'assignment.dispatch', { trackId, expectedGeneration: 1 })).assignment.generation, 2)
  else assert.equal((await view()).now.length, 0)
})

test('hot disable does not trap the daemon: explicit revoke fences an unreachable terminal without closing its tab', async t => {
  const { tool, wire, fm, mate, port, tryStop } = await lab(t)
  await tool('dispatch', { trackId })
  const old = mate()
  saveGlobalConfig({ ...cfg, surface: { terminal: 'none' } })
  const calls = port.calls.length
  assert.equal(await tryStop(), false)
  const { followUp } = ok(await wire(fm, 'assignment.revoke', { trackId, expectedGeneration: 1, reason: 'unreachable' }))
  assert.equal(followUp.status, 'repair')
  denied(await wire(old, 'report', { trackId, report }), 'STALE_BINDING')
  assert.equal(port.calls.length, calls)
  saveGlobalConfig(cfg)
  const cleanup = () => wire(fm, 'assignment.cleanup', { trackId, resourceId: followUp.resourceId })
  assert.equal(ok(await cleanup()).followUp.status, 'repair')
  assert.equal(port.panes.length, 1)
  port.agents.length = port.panes.length = 0
  assert.equal(ok(await cleanup()).followUp.status, 'ready')
  assert.equal(await tryStop(), true)
})

test('SIGKILL the isolated Fleet owner; a real offline daemon can revoke without contacting Herdr and persists cleanup across restart', async t => {
  const r = rig(t)
  mkdirSync(r.runtime, { mode: 0o700 })
  copyFileSync(r.key().file, r.operator.file)
  // The temporary owner runs the real writer + Fleet with only the terminal substituted. No graceful close.
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { randomUUID } from 'node:crypto'
    import { Workspaces, digest } from './dist/daemon/workspaces.js'
    import { configured } from './dist/managed/drivers.js'
    import { readSecretFile } from './dist/client/wire.js'
    import { saveGlobalConfig } from './dist/surface/config.js'
    import { terminal } from './test/terminal.mjs'
    const port = terminal(), caller = digest(readSecretFile(${JSON.stringify(r.operator.file)}))
    saveGlobalConfig(${JSON.stringify(cfg)})
    const ws = new Workspaces(${JSON.stringify(r.runtime)}, caller, ${JSON.stringify(r.socketPath)}, configured(${JSON.stringify(r.runtime)}, () => port.surface))
    const write = command => ws.call({ workspace: ${JSON.stringify(r.root)}, opId: randomUUID(), command }, { caller, generation: undefined })
    await write({ verb: 'workspace.init', name: 'crash' })
    await write({ verb: 'track.open', ...${JSON.stringify(track)} })
    await write({ verb: 'assignment.dispatch', trackId: 'sample' })
    process.send(port.tabs[0].env.ANCHOR_RESOURCE)
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { HOME: r.base, TMPDIR: r.base, PATH: process.env.PATH,
    ANCHOR_CONFIG_DIR: join(r.base, 'owner-cfg'), PI_OFFLINE: '1' } })
  t.after(() => { if (owner.exitCode === null && !owner.signalCode) owner.kill('SIGKILL') })
  const [resourceId] = await once(owner, 'message', { signal: AbortSignal.timeout(6000) })
  owner.kill('SIGKILL'); await once(owner, 'exit')
  const stale = { file: join(r.runtime, 'keys', `mate-${resourceId}.key`), generation: 1 }
  await r.start() // real main.ts with private runtime, no inherited configuration, no Herdr
  denied(await r.wire(r.operator, 'assignment.resume', resume), 'PRESENCE_UNKNOWN')
  assert.equal(ok(await r.wire(r.operator, 'assignment.revoke', { trackId, expectedGeneration: 1, reason: 'cancel' })).followUp.status, 'repair')
  denied(await r.wire(stale, 'report', { trackId, report }), 'STALE_BINDING')
  await r.stop(); await r.start()
  const after = ok(await r.wire(r.operator, 'view'))
  assert.equal(after.now[0].assignment, null)
  assert.equal(after.cleanup[0].resourceId, resourceId)
  assert.match(after.cleanup[0].reason, /Herdr.*t1/)
})

test('registered AGY after graceful restart resumes only the saved conversation, never replays an unconfirmed batch', async t => {
  const { port, view, tool, wire, mate, operator, restart, tryStop } = await lab(t)
  await tool('dispatch', { trackId })
  ok(await wire(mate(), 'session.set', { trackId, conversation: 'real-conversation' }))
  port.agents[0].agent_status = 'working'
  assert.equal(await tryStop(), false)
  port.agents[0].agent_status = 'idle'
  assert.equal(await tryStop(), true)
  await restart()
  assert.equal((await view()).now[0].connection, 'rebind-required')
  ok(await wire(operator, 'assignment.resume', resume))
  assert.deepEqual(port.tabs.at(-1).argv.slice(-2), ['--conversation', 'real-conversation'])
  assert.equal(port.prompts.length, 1)
  assert.equal((await view()).deliveries[0].reconcile, true)
})

test('managed loss and restart: no silent wake, no old live terminal duplication; missing handle fails closed', async t => {
  const { port, view, tool, operator, restart, wire, tell } = await lab(t)
  await tool('dispatch', { trackId })
  port.agents[0].interactive_ready = false
  ok(await tell())
  await until(async () => (await view()).inbox.some(i => i.detail.notice?.kind === 'contact-lost'))
  await restart()
  denied(await wire(operator, 'assignment.resume', resume), 'PRESENCE_UNKNOWN')
  assert.equal(port.tabs.length, 1)
  port.agents.length = port.panes.length = 0
  denied(await wire(operator, 'assignment.resume', resume), 'NO_SESSION_REFERENCE')
  assert.equal(port.tabs.length, 1)
})

test('real CLI and daemon: manual start, hot reload, disabled surface and disabled network never spawn an agent', async t => {
  const r = rig(t)
  const env = { HOME: r.base, TMPDIR: r.base, PATH: process.env.PATH, ANCHOR_CONFIG_DIR: join(r.base, 'cfg'), ANCHOR_RUNTIME: r.runtime, PI_OFFLINE: '1' }
  async function cli(...args) {
    const result = await promisify(execFile)(process.execPath, ['bin/anchor', '-w', r.root, '--operator', '--json', ...args], { env })
      .catch(error => error)
    return JSON.parse(result.stdout)
  }
  const { pid } = ok(await cli('daemon', 'start'))
  try {
    ok(await cli('init', r.root)); ok(await cli('track', 'open', 'sample', '--title', '中文'))
    const preset = await cli('config', 'preset', 'set', 'neon', '--host', 'agy', '--model', 'gemini-neon', '--effort', 'xhigh')
    assert.equal(preset.config.mode, 'interactive')
    denied(await cli('dispatch', 'sample', '--preset', 'neon'), 'MANAGED_UNAVAILABLE')
    await cli('config', 'surface', 'set', '--terminal', 'herdr')
    denied(await cli('dispatch', 'sample', '--preset', 'neon'), 'MODEL_UNAVAILABLE')
    denied(await cli('dispatch', 'sample', '--preset', 'neon', '--headless'), 'PRESET_CONFLICT')
    assert.equal(ok(await cli('view')).now[0].assignment, null)
    assert.match((await cli('--track', 'sample', '--host', 'agy', '--effort', 'xhigh', '--conversation', 'conv', '--dry-run')).message, /conv/)
  } finally { process.kill(pid, 'SIGTERM'); await delay(200) }
})

test('Firstmate open uses a unique legal Herdr 22 name even without a managed resource', async t => {
  const r = rig(t)
  await r.setup()
  process.env.ANCHOR_RUNTIME = r.runtime
  process.env.ANCHOR_CONFIG_DIR = join(r.base, 'config')
  t.after(() => { delete process.env.ANCHOR_RUNTIME; delete process.env.ANCHOR_CONFIG_DIR })
  const port = terminal()
  const open = () => openStation({ workspace: r.root, herdr: port.surface })
  const first = await open(), next = await open()
  assert.match(first.herdr.name, /^[a-z][a-z0-9_-]{0,31}$/)
  assert.notEqual(next.herdr.name, first.herdr.name)
  assert.equal(port.agents[0].display_agent, 'firstmate')
})

test('nonzero local Pi launch is not success', async t => {
  const r = rig(t)
  await r.setup()
  process.env.ANCHOR_RUNTIME = r.runtime
  process.env.ANCHOR_CONFIG_DIR = join(r.base, 'config')
  t.after(() => { delete process.env.ANCHOR_RUNTIME; delete process.env.ANCHOR_CONFIG_DIR })
  await assert.rejects(openStation({ workspace: r.root, runLocal: () => ({ status: 1 }) }), /Pi Firstmate failed/)
})

test('background job survives SIGKILL of actual parent: Bash grammar, complete log from byte zero, one unprivileged Notice', async t => {
  const r = rig(t)
  const { w } = await r.setup()
  const payload = { command: '[[ -d . ]] && printf "%08000d" 1; sleep 0.7; printf done', cwd: realpathSync(r.root),
    workspaceRoot: r.root, workspaceId: w.workspace, socketPath: r.socketPath, waitMs: 40 }
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `import { runAutoBackground } from './dist/surface/background.js';
    const job = await runAutoBackground({ ...${JSON.stringify(payload)}, isActive: () => true, onActiveExit() {} });
    process.send(job); setInterval(() => {}, 1000)`], { stdio: ['ignore','ignore','inherit','ipc'], env: { ...process.env, SHELL: '/nonexistent/fish' } })
  t.after(() => { if (parent.exitCode == null && !parent.signalCode) parent.kill('SIGKILL') })
  const [job] = await once(parent, 'message')
  parent.kill('SIGKILL'); await once(parent, 'exit')
  const notices = await until(async () => {
    const matches = ok(await r.wire(r.operator, 'view')).inbox.filter(i => i.detail.notice?.noticeId === `bg:${job.jobId}`)
    return matches.length && matches
  })
  assert.equal(notices.length, 1)
  assert.equal(readFileSync(job.logPath, 'utf8'), '0'.repeat(7999) + '1done')
  assert.equal(statSync(job.logPath).mode & 0o777, 0o600)
})
