// Real Wire, SQLite, policy, Pi tool descriptors and terminal adapter; only Herdr and the interactive UI are substitutes.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { http } from '../dist/daemon/http.js'
import { Workspaces } from '../dist/daemon/workspaces.js'
import { configured } from '../dist/managed/drivers.js'
import { tools } from '../dist/client/tools.js'
import { saveGlobalConfig } from '../dist/surface/config.js'
import anchor from '../dist/pi/index.js'
import { denied, ok, rig, trackId, report, judgment, question } from './rig.mjs'
import { terminal } from './terminal.mjs'

const profiles = { neon: { host: 'agy', model: 'gemini-neon', mode: 'interactive', effort: 'xhigh' },
  astra: { host: 'pi', model: 'openai/gpt-6.3-astra', mode: 'interactive', thinking: 'max' } }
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
  return { ...r, fm, tool, port, view, mate, tell, async restart() { await close(); await open() } }
}
function piReady(t, host) {
  if (host !== 'pi') return
  const handlers = {}, original = { ...process.env }
  Object.assign(process.env, t.env)
  try {
    anchor({ on: (name, handler) => { handlers[name] = handler }, registerTool() {}, registerCommand() {}, getThinkingLevel: () => 'max' })
    return handlers.session_start({}, { hasUI: false, cwd: t.env.ANCHOR_WORKSPACE, isIdle: () => true,
      model: { provider: 'openai', id: 'gpt-6.3-astra' }, sessionManager: { getSessionFile: () => t.env.ANCHOR_SESSION_FILE } })
  } finally {
    for (const key in t.env) if (key in original) process.env[key] = original[key]; else delete process.env[key]
  }
}

test('managed terminal: no precommit success, cleanup on missing Pi proof or Fish startup failure; repair after commit', async t => {
  const { port, view, tool, runtime, wire, operator } = await lab(t)
  port.failStart = true
  await assert.rejects(tool('dispatch', { trackId, preset: 'neon' }), /NOT_READY/)
  port.failStart = false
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
  assert.equal(port.tabs.length, 3)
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
