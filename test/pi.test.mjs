// Real Pi package loader + offline SDK session and real UDS. The model stream and interactive UI are substitutes.
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { configured } from '../dist/managed/pi.js'
import anchor from '../dist/pi/index.js'
import { connect } from '../dist/pi/firstmate.js'
import { tools as anchorTools } from '../dist/client/tools.js'
import { call } from '../dist/client/wire.js'
import { denied, ok, question, report, rig, trackId } from './rig.mjs'

async function waitFor(fn) {
  for (let i = 0; i < 180; i++) {
    const value = await fn()
    if (value) return value
    await delay(20)
  }
  assert.fail('timed out waiting for Pi')
}
function setupPi(t, r) {
  for (const [name, value] of Object.entries({ ANCHOR_RUNTIME: r.runtime, ANCHOR_OPERATOR_FILE: r.operator.file,
    ANCHOR_WORKSPACE: r.root, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: join(r.base, 'pi') })) {
    assert.equal(process.env[name], undefined)
    process.env[name] = value
    t.after(() => { delete process.env[name] })
  }
}
function stub(r) {
  const commands = new Map(), tools = new Map(), handlers = new Map()
  const status = [], notices = [], messages = [], entries = []
  const widgets = new Map(), events = new Map(), names = []
  const active = new Set(['read'])
  const ctx = { sessionManager: { getSessionId: () => 'test-session', getEntries: () => entries }, isIdle: () => !ctx.busy, busy: false,
    hasPendingMessages: () => false, hasUI: true,
    ui: {
      notify: text => notices.push(text),
      setStatus: (_, text) => status.push(text),
      setWidget: (key, lines) => { if (lines === undefined) widgets.delete(key); else widgets.set(key, lines) },
    } }
  anchor({
    events: { on: (name, fn) => events.set(name, fn) },
    getActiveTools: () => [...active], setActiveTools: list => { active.clear(); for (const item of list) active.add(item) },
    setSessionName: name => names.push(name), getSessionName: () => names.at(-1),
    registerCommand: (name, obj) => commands.set(name, obj), registerTool: def => {
      tools.set(def.name, def)
      if (def.defaultActive !== false) active.add(def.name)
    },
    on: (name, handler) => handlers.set(name, handler),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage(message, options) {
      messages.push({ message, options })
      handlers.get('message_end')({ message: { ...message, role: 'custom' } }, ctx)
    },
  })
  const command = action => commands.get('anchor').handler(action, ctx)
  const run = async (name, args = {}) => ok((await tools.get('anchor_' + name).execute('call', args)).details)
  return { commands, tools, ctx, status, notices, messages, widgets, entries, command, run, handlers, active, events, names, root: r.root }
}

test('Pi entry: loading is passive, observer cannot write/nudge, exact role tools, coalesced zero-turn attention and targeted callback', async t => {
  const r = rig(t)
  setupPi(t, r)
  const ui = stub(r)
  assert.equal(existsSync(r.socketPath), false)
  const { wire, operator } = r
  const { w, fm, mate } = await r.setup()
  const notice = { workspace: w.workspace, noticeId: 'existing', kind: 'exit', summary: 'old problem', evidence: 'log:1' }
  ok(await wire(null, 'notice.emit', { notice }))
  for (const verb of ['lease_acquire', 'approval_grant', 'report', 'mailbox_begin', 'assignment_confirm'])
    assert.equal(ui.tools.has('anchor_' + verb), false)
  await assert.rejects(ui.run('view'), /CONNECT_FIRST/)
  await ui.command('connect')
  await waitFor(() => ui.active.has('anchor_view'))
  assert.deepEqual([...ui.active], ['read', 'anchor_view'])
  assert.equal((await ui.run('view')).role, 'observer')
  await assert.rejects(ui.run('notice_ack', { noticeId: 'existing' }), /NOT_ACTIVE/)
  await ui.command('takeover 1')
  await waitFor(() => ui.active.has('anchor_tell'))
  assert.equal(ui.names.at(-1), 'firstmate')
  assert.match(ui.status.at(-1), /◎ crew · 1 alert/)
  assert.match(ui.handlers.get('before_agent_start')({ systemPrompt: 'base' }).systemPrompt, /North@3581870.*Anchor Firstmate/s)
  denied(await wire(fm, 'view'), 'STALE_LEASE')
  assert.equal((await ui.run('identity')).generation, 2)
  await delay(280)
  assert.deepEqual(ui.notices, [])
  const { eventId } = ok(await wire(mate, 'report', { trackId, report }))
  ok(await wire(mate, 'return', { trackId, message: 'finished', reportEventId: eventId }))
  ok(await wire(mate, 'pending.open', { trackId, question: { ...question, target: 'user' } }))
  ok(await wire(null, 'notice.emit', { notice: { ...notice, noticeId: 'later' } }))
  await waitFor(() => ui.notices.length)
  assert.deepEqual(ui.notices, ['Anchor · 3 request · Inbox'])
  assert.equal(ui.messages.length, 0)
  ui.ctx.busy = true
  ui.handlers.get('agent_start')()
  const req = ok(await wire(mate, 'pending.open', { trackId, question }))
  await delay(80)
  assert.equal(ui.messages.length, 0)
  ui.ctx.busy = false
  ui.handlers.get('agent_settled')()
  await waitFor(() => ui.messages.length)
  const { message, options } = ui.messages[0]
  assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' })
  assert.equal(message.details.authority, 'Context-Only')
  assert.equal(message.details.items.length, 1)
  assert.equal(message.details.items[0].pendingId, req.pendingId)
  assert.match(message.content, /Which source/)
  await waitFor(async () => ok(await wire(operator, 'view')).deliveries[0]?.status === 'accepted')
  assert.equal((await ui.run('mailbox_pull')).queue.length, 1)
  ok(await wire(mate, 'report', { trackId, report }))
  await delay(80)
  assert.equal(ui.messages.length, 1)
  await ui.run('mailbox_ack', { items: [req.eventId] })
  assert.equal((await ui.run('mailbox_pull')).queue.length, 0)
  assert.ok((await ui.run('view')).now[0].waiting.some(p => p.pendingId === req.pendingId))
  await ui.run('pending_resolve', { trackId, pendingId: req.pendingId, resolution: 'See section 1', opId: 'answer' })
  assert.equal((await ui.run('operation_get', { id: 'answer' })).committed, true)
  assert.equal(ok(await wire(mate, 'mailbox.pull')).queue.find(i => i._tag === 'PendingResolved').resolution, 'See section 1')
  await assert.rejects(ui.run('tell', { trackId, mode: 'queue', envelope: { agentContent: { form: 'Fact', text: 'yes' }, quotedUser: 'yes' } }))
  await ui.handlers.get('session_shutdown')()
  assert.equal(ok(await wire(operator, 'view')).lease, null)
})

test('discussion → return to origin and confirm in-place enrollment: real JSONL, Wire, atomic parked Track, no lease takeover', async t => {
  const r = rig(t)
  setupPi(t, r)
  const { fm } = await r.setup()
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const sm = SessionManager.create(r.root, join(r.base, 'pi-sessions'))
  sm.appendMessage({ role: 'user', content: '请讨论', timestamp: Date.now() })
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '保留回答' }], timestamp: Date.now() })
  const { executeBranch } = await import('../dist/surface/branch.js')
  const { createHerdrSurface } = await import('../dist/surface/herdr.js')
  const { receiveDiscussions } = await import('../dist/surface/discussion.js')
  const fork = await executeBranch({ rawArgs: '--keep 分支', ctx: { cwd: r.root, sessionManager: sm },
    originStation: 'firstmate', workspaceRoot: r.root, herdr: createHerdrSurface({ terminal: 'none' }) })
  assert.match(readFileSync(fork.sessionFile, 'utf8'), /保留回答/)
  const ui = stub(r)
  ui.ctx.sessionManager = SessionManager.open(fork.sessionFile)
  ui.ctx.model = { provider: 'openai', id: 'gpt-6.3-astra' }
  ui.ctx.cwd = r.root
  const branch = args => ui.commands.get('branch').handler(args, ui.ctx)
  const view = async () => ok(await r.wire(fm, 'view'))
  t.after(() => ui.handlers.get('session_shutdown')({}, ui.ctx))
  await ui.handlers.get('session_start')({ reason: 'resume' }, ui.ctx)
  assert.equal(ui.names.at(-1), 'branch: 分支')
  assert.deepEqual([...ui.active], ['read'])
  assert.match(ui.handlers.get('before_agent_start')({ systemPrompt: 'base' }).systemPrompt, /Free discussion/)
  assert.deepEqual(ui.widgets.get('anchor-focus'), ['Focus · 分支'])
  await assert.rejects(ui.command('connect'), /FORBIDDEN/)
  await branch('--return 分支结论')
  const notes = []
  receiveDiscussions(r.root, 'other', v => notes.push(v))
  assert.equal(notes.length, 0)
  receiveDiscussions(r.root, sm.getSessionId(), v => notes.push(v))
  assert.equal(notes.length, 1)
  assert.match(notes[0], /Context-Only.*分支结论/s)
  ui.ctx.ui.confirm = async () => false
  await assert.rejects(branch('--promote discussion'), /USER_REQUIRED/)
  assert.equal((await view()).now.length, 1)
  ui.ctx.ui.confirm = async () => true
  await assert.rejects(branch('--promote sample'), /TRACK_EXISTS/)
  assert.equal((await view()).now.length, 1)
  // Abandon the first invitation between its commit and the branch's session identity recheck.
  const manager = ui.ctx.sessionManager
  ui.ctx.model = { provider: 'openai', get id() { ui.ctx.sessionManager = { getSessionId: () => 'switched' }; return 'gpt-6.3-astra' } }
  await assert.rejects(branch('--promote abandoned'), /ECHO_MISMATCH/)
  ui.ctx.sessionManager = manager
  ui.ctx.model = { provider: 'openai', id: 'gpt-6.3-astra' }
  assert.equal((await view()).now.length, 1)
  await branch('--promote discussion')
  await waitFor(() => ui.active.has('anchor_report'))
  assert.ok(!ui.active.has('anchor_tell') && !ui.active.has('anchor_bash'))
  const now = (await view()).now.find(t => t.trackId === 'discussion')
  assert.equal(now.status, 'parked')
  assert.equal(now.assignment.mode, 'companion')
  assert.equal(ui.names.at(-1), 'mate:discussion')
  assert.equal((await ui.run('identity')).station.trackId, 'discussion')
  assert.equal((await ui.run('mailbox_pull')).queue[0]._tag, 'Brief')
  await assert.rejects(branch('--promote duplicate'), /FORBIDDEN/)
  await ui.handlers.get('session_shutdown')({}, ui.ctx)
  await ui.handlers.get('session_start')({ reason: 'resume' }, ui.ctx)
  await waitFor(() => ui.active.has('anchor_report'))
  assert.equal((await view()).lease.generation, 1)
  assert.deepEqual(ok(await r.wire(fm, 'history', { trackId: 'discussion' })).map(e => e.fact._tag), ['TrackOpened', 'Attached'])
})

test('branch invitations: changing target invalidates the previous echo; only one parked enrollment for this session', async t => {
  const r = rig(t)
  await r.setup()
  const key = r.key()
  const invite = (id, claim = key.claim) => r.wire(r.operator, 'branch.invite', { trackId: id, claim, title: 'Discussion', session: 'branch-1', model: 'offline' })
  const confirm = (echo, session = 'branch-1') => r.wire(key, 'assignment.confirm', { echo, resumeHandle: `pi:${session}` })
  const first = ok(await invite('idea')).echo
  denied(await confirm(first, 'wrong'), 'SESSION_MISMATCH')
  const second = ok(await invite('new-id')).echo
  denied(await confirm(first), 'INVALID_INVITATION')
  assert.deepEqual(ok(await invite('new-id')).echo, second)
  assert.equal(ok(await confirm(second)).assignment.trackId, 'new-id')
  denied(await invite('again', r.key().claim), 'STALE_BINDING')
  assert.deepEqual(ok(await r.wire(r.operator, 'history', { trackId: 'idea' })), [])
})

async function enrolled(t) {
  const r = rig(t)
  setupPi(t, r)
  const { fm } = await r.setup()
  const ui = stub(r)
  ui.ctx.model = { provider: 'mock', id: 'offline' }
  ui.ctx.ui.confirm = async () => true
  // A persisted marker and path are only context. The isolated Wire still requires a private credential.
  ui.entries.push({ type: 'custom', customType: 'anchor.branch', data: { originSession: 'original', topic: 'idea' } })
  ui.ctx.sessionManager.getSessionFile = () => join(r.root, '.anchor', 'sessions', 'branches', 'test-session.jsonl')
  const start = () => ui.handlers.get('session_start')({ reason: 'resume' }, ui.ctx)
  const stop = () => ui.handlers.get('session_shutdown')({}, ui.ctx)
  const branch = args => ui.commands.get('branch').handler(args, ui.ctx)
  t.after(stop)
  await start(); await branch('--promote idea')
  await waitFor(() => ui.active.has('anchor_report'))
  return { ...r, ui, fm, start, stop, branch, view: async () => ok(await r.wire(fm, 'view')) }
}

for (const outcome of ['handover', 'revoke', 'retire']) test(`formerly enrolled Pi branch after ${outcome} reopens as historical, not free`, async t => {
  const { ui, fm, start, stop, branch, view, wire, attach } = await enrolled(t)
  await stop()
  if (outcome === 'handover') await attach(fm, 1, 'idea')
  else if (outcome === 'revoke') ok(await wire(fm, 'assignment.revoke', { trackId: 'idea', reason: 'end', expectedGeneration: 1 }))
  else ok(await wire(fm, 'track.retire', { trackId: 'idea', reason: 'end', review: { _tag: 'None' }, remaining: { _tag: 'NoneRemaining' } }))
  await start()
  assert.match(ui.status.at(-1) ?? '', /historical/)
  assert.equal(ui.handlers.get('before_agent_start')({ systemPrompt: 'base' }), undefined)
  assert.deepEqual([...ui.active], ['read'])
  await assert.rejects(branch('--return stale'), /FORBIDDEN/)
  await assert.rejects(branch('--promote duplicate'), /FORBIDDEN/)
  await assert.rejects(ui.command('connect'), /FORBIDDEN/)
  assert.ok(!(await view()).now.some(t => t.trackId === 'duplicate'))
})

test('companion busy and settled in the same millisecond still converge to idle', async t => {
  const { ui, view } = await enrolled(t)
  const state = async () => (await view()).now.find(t => t.trackId === 'idea').presence.state
  const original = Date.now, time = original() + 1
  Date.now = () => time
  try {
    ui.ctx.busy = true; ui.handlers.get('agent_start')()
    await waitFor(async () => await state() === 'busy')
    ui.ctx.busy = false; ui.handlers.get('agent_settled')()
    await waitFor(async () => await state() === 'idle')
  } finally { Date.now = original }
})

test('Pi /takeover requests fresh context only when idle; replacement session gets the next lease, no replay of old prompt', async t => {
  const r = rig(t)
  setupPi(t, r)
  await r.setup()
  const ui = stub(r)
  await ui.handlers.get('session_start')({ reason: 'startup' }, ui.ctx)
  await ui.command('takeover 1')
  await waitFor(() => ui.active.has('anchor_tell'))
  const replace = () => ui.commands.get('takeover').handler('', ui.ctx)
  ui.ctx.busy = true
  await assert.rejects(replace(), /NOT_IDLE/)
  ui.ctx.busy = false
  let next
  ui.ctx.newSession = async ({ setup }) => {
    await ui.handlers.get('session_before_switch')({ reason: 'new' }, ui.ctx)
    await ui.handlers.get('session_shutdown')({}, ui.ctx)
    next = stub(r)
    next.ctx.sessionManager.getSessionId = () => 'fresh-session'
    await setup({ ...next.ctx.sessionManager, appendCustomEntry: (customType, data) => next.entries.push({ type: 'custom', customType, data }) })
    await next.handlers.get('session_start')({ reason: 'new' }, next.ctx)
    return { cancelled: false }
  }
  await replace()
  try {
    await waitFor(() => next.active.has('anchor_tell'))
    assert.equal((await next.run('identity')).generation, 3)
    assert.deepEqual([...ui.active], ['read'])
    assert.equal(next.messages.length, 0)
  } finally { await next.handlers.get('session_shutdown')({}, next.ctx) }
})

test('Pi reconnect: offline backlog calibrates, accepted without ACK stays held, a new callback is not starved', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  const { wire, operator } = r
  const conn = { workspace: r.root, access: { socketPath: r.socketPath, secret: readFileSync(operator.file, 'utf8') } }
  const statuses = [], received = [], notifications = []
  const ui = { idle: () => true, status: text => statuses.push(text), notify: (...args) => notifications.push(args),
    async inject(batchId, items) { received.push({ batchId, items }); return 'accepted' } }
  const a = await connect(conn, 's1', ui, fm.generation)
  await waitFor(() => statuses.length)
  const first = ok(await wire(mate, 'pending.open', { trackId, question }))
  await waitFor(async () => ok(await wire(operator, 'view')).deliveries[0]?.status === 'accepted')
  const previous = a.current(true).access
  await a.close()
  ok(await wire(mate, 'pending.open', { trackId, question: { ...question, target: 'user' } }))
  const second = ok(await wire(mate, 'pending.open', { trackId, question }))
  const b = await connect(conn, 's2', ui)
  await waitFor(() => received.length === 2)
  assert.deepEqual(received.map(p => p.items.map(i => i.pendingId)), [[first.pendingId], [second.pendingId]])
  denied(await call(previous, { workspace: r.root, opId: 'stale', command: { verb: 'mailbox.ack', items: [first.eventId] } }), 'STALE_LEASE')
  await delay(270)
  assert.deepEqual(notifications, [])
  const next = await r.lease(3)
  await waitFor(() => statuses.some(v => v.includes('STALE_LEASE')))
  assert.throws(() => b.current(true), /NOT_ACTIVE/)
  await b.close()
  assert.equal(ok(await wire(next, 'mailbox.pull')).queue.length, 2)
})

test('cutting the live SSE socket stops writes, then reuses the same lease and drains without replaying offline nudges', async t => {
  const r = rig(t)
  const { w, mate } = await r.setup()
  const socketPath = join(r.base, 'proxy.sock')
  const streams = []
  const proxy = createServer(client => {
    const daemon = createConnection(r.socketPath)
    client.once('data', request => { if (request.toString().startsWith('GET /v1/changes')) streams.push(client) })
    client.once('close', () => daemon.destroy()).on('error', () => {})
    daemon.once('close', () => client.destroy()).on('error', () => {})
    client.pipe(daemon).pipe(client)
  })
  proxy.listen(socketPath)
  await once(proxy, 'listening')
  const operator = { workspace: r.root, access: { socketPath, secret: readFileSync(r.operator.file, 'utf8') } }
  const statuses = [], notices = [], messages = []
  const client = await connect(operator, 'test', { idle: () => true, status: value => statuses.push(value),
    notify: (_, n) => notices.push(n), async inject(_, items) { messages.push(items); return 'accepted' } }, 1)
  try {
    await waitFor(() => streams[0] && statuses.some(v => v.startsWith('firstmate')))
    const access = client.current(true).access
    streams[0].destroy()
    await waitFor(() => statuses.some(v => v.startsWith('stale')))
    assert.throws(() => client.current(true), /NOT_ACTIVE/)
    const notice = { workspace: w.workspace, noticeId: 'offline', kind: 'exit', summary: 'missed', evidence: 'log' }
    ok(await r.wire(null, 'notice.emit', { notice }))
    const { pendingId } = ok(await r.wire(mate, 'pending.open', { trackId, question }))
    await waitFor(() => streams[1] && messages.length)
    assert.deepEqual(client.current(true).access, access)
    assert.deepEqual(messages.map(items => items.map(i => i.pendingId)), [[pendingId]])
    await delay(260)
    assert.deepEqual(notices, [])
    ok(await r.wire(null, 'notice.emit', { notice: { ...notice, noticeId: 'online' } }))
    await waitFor(() => notices.length)
    assert.deepEqual(notices, [1])
    assert.equal(ok(await r.wire(r.operator, 'view')).inbox.length, 2)
  } finally {
    await client.close()
    for (const stream of streams) stream.destroy()
    proxy.close()
  }
})

function replaceStream(t, ModelRuntime) {
  const turns = []
  t.mock.method(ModelRuntime.prototype, 'streamSimple', (model, context) => {
    turns.push(context)
    const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      content: [{ type: 'text', text: 'fixture reply' }], stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0,
        cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
    return { async *[Symbol.asyncIterator]() { yield { type: 'start', partial: message }; yield { type: 'done', reason: 'stop', message } },
      async result() { return message } }
  })
  return turns
}

test('Pi package preflight: real loader deduplicates a symlink but reports duplicate tools from a distinct checkout', async t => {
  const r = rig(t)
  const { DefaultResourceLoader, SettingsManager } = await import('@earendil-works/pi-coding-agent')
  const { piPackagePath } = await import('../dist/surface/config.js')
  const pkg = fileURLToPath(new URL('../', import.meta.url))
  const alias = join(r.base, 'linked'), other = join(r.base, 'other'), agentDir = join(r.base, 'pi')
  mkdirSync(agentDir)
  symlinkSync(pkg, alias)
  mkdirSync(join(other, 'dist', 'pi'), { recursive: true })
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'anchor', type: 'module', pi: { extensions: ['./dist/pi/index.js'] } }))
  writeFileSync(join(other, 'dist', 'pi', 'index.js'), `export {default} from ${JSON.stringify(join(pkg, 'dist/pi/index.js'))}`)
  async function load(source) {
    const settings = { packages: [source] }
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings))
    const loader = new DefaultResourceLoader({ cwd: r.root, agentDir, settingsManager: SettingsManager.inMemory(settings),
      additionalExtensionPaths: [pkg], noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true })
    await loader.reload()
    return loader.getExtensions().extensions.filter(e => e.tools.has('anchor_view')).length
  }
  assert.equal(await load('../linked'), 1)
  assert.equal(realpathSync(piPackagePath(agentDir)), realpathSync(pkg))
  assert.equal(await load('../other'), 2)
  assert.throws(() => piPackagePath(agentDir), /piAgentDir/)
  assert.equal(realpathSync(piPackagePath(join(r.base, 'isolated'))), realpathSync(pkg))
  assert.equal(existsSync(r.socketPath), false)
})

test('actual Pi loader, slash command and message hooks: one explicit coordination callback, no implicit consumption', async t => {
  const r = rig(t)
  const { mate } = await r.setup()
  setupPi(t, r)
  const { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } = await import('@earendil-works/pi-coding-agent')
  const turns = replaceStream(t, ModelRuntime)
  const cwd = realpathSync(r.root), agentDir = process.env.PI_CODING_AGENT_DIR
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    additionalExtensionPaths: [fileURLToPath(new URL('../', import.meta.url))], noExtensions: true,
    noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true })
  await resourceLoader.reload()
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, allowModelNetwork: false })
  await modelRuntime.setRuntimeApiKey('openai', 'offline-only')
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, resourceLoader, settingsManager,
    model: modelRuntime.getModel('openai', 'gpt-4.1'), noTools: 'builtin', sessionManager: SessionManager.inMemory(cwd) })
  const errors = []
  const view = async () => ok(await r.wire(r.operator, 'view'))
  try {
    await session.bindExtensions({ mode: 'print', onError: e => errors.push(e) })
    await session.prompt('/anchor takeover 1')
    await waitFor(async () => (await view()).lease?.presence.state === 'idle')
    const { eventId } = ok(await r.wire(mate, 'report', { trackId, report }))
    const { returnId } = ok(await r.wire(mate, 'return', { trackId, reportEventId: eventId, message: 'user only' }))
    await delay(240)
    assert.deepEqual(turns, [])
    const request = ok(await r.wire(mate, 'pending.open', { trackId, question }))
    await waitFor(async () => turns.length && (await view()).deliveries[0]?.status === 'accepted')
    await session.waitForIdle()
    assert.equal(turns.length, 1)
    const payload = JSON.stringify(turns[0].messages)
    assert.ok(payload.includes(request.pendingId))
    assert.ok(!payload.includes(returnId))
    await session.prompt('/anchor release')
    assert.equal((await view()).lease, null)
    assert.equal((await view()).deliveries[0].reconcile, true)
    assert.deepEqual(errors, [])
  } finally { session.dispose() }
})

test('actual Pi 1.10 loader reads the package entry; managed SDK uses only scoped tools and resumes exact JSONL, model stream replaced', async t => {
  const r = rig(t)
  setupPi(t, r)
  const { DefaultResourceLoader, ModelRuntime, SettingsManager } = await import('@earendil-works/pi-coding-agent')
  const root = realpathSync(r.root)
  const pkg = fileURLToPath(new URL('../', import.meta.url))
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: process.env.PI_CODING_AGENT_DIR,
    settingsManager: SettingsManager.inMemory(), additionalExtensionPaths: [pkg], noExtensions: true,
    noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true })
  await loader.reload()
  const loaded = loader.getExtensions()
  assert.deepEqual(loaded.errors, [])
  const ext = loaded.extensions.find(x => x.tools.has('anchor_view'))
  assert.ok(ext?.commands.has('anchor'))
  assert.ok(ext.tools.has('anchor_assignment_handover_managed'))
  assert.equal(existsSync(r.socketPath), false)
  mkdirSync(join(root, '.anchor'), { mode: 0o700 })
  mkdirSync(r.runtime, { mode: 0o700 })
  const profile = { host: 'pi', model: 'openai/gpt-4.1' }
  const file = join(r.runtime, 'managed.json')
  writeFileSync(file, JSON.stringify({ mate: 'tiny', presets: [{ name: 'tiny', ...profile }] }), { mode: 0o600 })
  const driver = configured(r.runtime)(root, r.socketPath)
  assert.throws(() => driver.resolve({ model: 'another' }), /PRESET_CONFLICT/)
  assert.throws(() => driver.resolve({ preset: 'missing' }), /PRESET_REQUIRED/)
  writeFileSync(join(r.runtime, 'pi', 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'no-network-fixture' } }), { mode: 0o600 })
  const turns = replaceStream(t, ModelRuntime)
  const intent = { kind: 'new', resourceId: 'r', workspace: 'area', trackId, generation: 1, daemonId: 'd', profile: driver.resolve({}) }
  const signals = []
  const session = await driver.prepare(intent, signal => signals.push(signal))
  assert.equal(turns.length, 0)
  assert.equal(session.observe().state, 'idle')
  const { resumeHandle } = session.evidence
  const packet = { mode: 'queue', batchId: 'batch', items: [{ _tag: 'Brief', trackId, id: 'brief', at: 1, generation: 1,
    title: 'Investigate', approvalIds: [], mode: 'queue' }] }
  assert.equal((await session.deliver(packet)).status, 'accepted')
  await waitFor(() => session.observe().state === 'idle')
  assert.deepEqual(signals.filter(v => v?.failure), [])
  assert.equal(turns.length, 1)
  const active = turns[0].messages.flatMap(m => m.toolsAdded ?? [])
  assert.ok(active.some(t => t.name === 'anchor_report'))
  assert.ok(active.every(t => t.name.startsWith('anchor_') && t.name !== 'anchor_tell'))
  assert.match(JSON.stringify(turns[0].messages), /Context-Only/)
  await session.release()
  const resume = { ...intent, kind: 'resume', resourceId: 'r2', resumeHandle }
  const next = await driver.prepare(resume, () => {})
  assert.equal(next.evidence.resumeHandle, resumeHandle)
  assert.notEqual(next.evidence.claim, session.evidence.claim)
  assert.equal(turns.length, 1)
  await next.release()
  await assert.rejects(driver.prepare({ ...resume, resumeHandle: 'missing.jsonl' }, () => {}), /ENOENT/)
  await assert.rejects(driver.prepare({ ...resume, resumeHandle: '../other.jsonl' }, () => {}), /BAD_RESUME_HANDLE/)
})

test('Pi lifecycle regression: session_before_switch/fork release lease, close during SSE outage does not throw, steer after idle rejects without starting a turn', async t => {
  const r = rig(t)
  setupPi(t, r)
  const ui = stub(r)
  await r.setup()
  await ui.command('takeover 1')
  await waitFor(() => ui.active.has('anchor_tell'))
  assert.equal(ok(await r.wire(r.operator, 'view')).lease.generation, 2)
  await ui.handlers.get('session_before_switch')({}, ui.ctx)
  assert.equal(ok(await r.wire(r.operator, 'view')).lease, null)
  assert.equal(ui.status.at(-1), undefined)
  await ui.command('connect')
  await waitFor(() => ui.active.has('anchor_tell'))
  await ui.handlers.get('session_before_fork')({}, ui.ctx)
  assert.equal(ok(await r.wire(r.operator, 'view')).lease, null)
  // Close while daemon is stopped (transient SSE outage): must resolve cleanly without throwing WIRE_UNAVAILABLE.
  await ui.command('connect')
  await waitFor(() => ui.active.has('anchor_tell'))
  await r.stop()
  await waitFor(() => ui.status.some(v => typeof v === 'string' && v.startsWith('stale')))
  await ui.handlers.get('session_shutdown')({}, ui.ctx)
  // Managed steer when session is idle / not streaming must return rejected without starting a turn.
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const turns = replaceStream(t, ModelRuntime)
  mkdirSync(join(r.runtime, 'pi'), { mode: 0o700, recursive: true })
  writeFileSync(join(r.runtime, 'managed.json'), JSON.stringify({ mate: 'tiny',
    presets: [{ name: 'tiny', host: 'pi', model: 'openai/gpt-4.1' }] }), { mode: 0o600 })
  writeFileSync(join(r.runtime, 'pi', 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'offline-only' } }), { mode: 0o600 })
  const driver = configured(r.runtime)(realpathSync(r.root), r.socketPath)
  const session = await driver.prepare({ kind: 'new', resourceId: 'r-steer', workspace: 'area', trackId, generation: 1,
    daemonId: 'd', profile: driver.resolve({}) }, () => {})
  try {
    const reply = await session.deliver({ mode: 'steer', batchId: 'b-steer', turn: 'ended', items: [] })
    assert.equal(reply.status, 'rejected')
    assert.equal(turns.length, 0)
  } finally { await session.release() }
})

test('tool schemas are multi-vendor portable and execute forwards AbortSignal', async () => {
  const forbidden = new Set(['not', 'prefixItems', 'exclusiveMinimum', '$ref', '$defs'])
  function assertPortable(node, path) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach((v, i) => assertPortable(v, `${path}[${i}]`))
    for (const [k, v] of Object.entries(node)) {
      assert.equal(forbidden.has(k), false, `forbidden JSON Schema keyword "${k}" at ${path}`)
      if (k === 'properties') {
        assert.equal(node.additionalProperties, false, `object at ${path} must set additionalProperties: false`)
        for (const [pk, pv] of Object.entries(v)) assertPortable(pv, `${path}.properties.${pk}`)
        continue
      }
      assertPortable(v, `${path}.${k}`)
    }
  }
  for (const role of ['firstmate', 'mate']) {
    const list = anchorTools(role, () => ({ workspace: '/tmp/unused', access: { socketPath: '/tmp/unused.sock' } }))
    assert.ok(list.length > 0)
    for (const tool of list) {
      assertPortable(tool.parameters, `${role}:${tool.name}`)
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean')
    }
  }
  // Pre-aborted AbortSignal must cancel tool execution immediately with WIRE_UNAVAILABLE rather than hanging.
  const ac = new AbortController()
  ac.abort(new Error('cancelled by user'))
  const viewTool = anchorTools('firstmate', () => ({ workspace: '/tmp/unused', access: { socketPath: '/tmp/unused.sock' } }))
    .find(t => t.name === 'anchor_view')
  await assert.rejects(viewTool.execute('call-1', {}, ac.signal), /WIRE_UNAVAILABLE/)
})

test('Pi surface widgets (/anchor view, /anchor focus) stay zero-turn and isolated from background SSE; readonly managed preset loads read tools', async t => {
  const r = rig(t)
  setupPi(t, r)
  const ui = stub(r)
  const { mate } = await r.setup()
  await ui.handlers.get('session_start')({ reason: 'startup' }, ui.ctx)
  await ui.command('takeover 1')
  await waitFor(() => ui.active.has('anchor_focus'))
  await ui.tools.get('anchor_focus').execute('focus', { topic: 'Ship Anchor live' })
  assert.deepEqual(ui.widgets.get('anchor-focus'), ['Focus · Ship Anchor live'])
  await ui.command('view')
  assert.ok(ui.widgets.get('anchor-view')?.some(l => l.includes('sample — Sample')))
  // Background report updates reactive view widget without clobbering foreground focus or triggering model turns.
  ok(await r.wire(mate, 'report', { trackId, report }))
  await waitFor(() => ui.widgets.get('anchor-view')?.some(l => l.includes('Compiled')))
  assert.deepEqual(ui.widgets.get('anchor-focus'), ['Focus · Ship Anchor live'])
  assert.equal(ui.messages.length, 0)
  await ui.command('view off')
  assert.equal(ui.widgets.has('anchor-view'), false)
  await ui.command('focus clear')
  assert.equal(ui.widgets.has('anchor-focus'), false)
  await ui.command('release')
  // Managed Pi preset with tools: 'readonly' activates Pi read-only tools alongside scoped Mate anchor_* tools.
  mkdirSync(join(r.runtime, 'pi'), { mode: 0o700, recursive: true })
  writeFileSync(join(r.runtime, 'managed.json'), JSON.stringify({ mate: 'ro',
    presets: [{ name: 'ro', host: 'pi', model: 'openai/gpt-4.1', tools: 'readonly' }] }), { mode: 0o600 })
  writeFileSync(join(r.runtime, 'pi', 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'offline-only' } }), { mode: 0o600 })
  const driver = configured(r.runtime)(realpathSync(r.root), r.socketPath)
  const session = await driver.prepare({ kind: 'new', resourceId: 'ro-1', workspace: 'area', trackId, generation: 1,
    daemonId: 'd', profile: driver.resolve({}) }, () => {})
  try { assert.equal(session.observe().state, 'idle') } finally { await session.release() }
})

test('Pi Tier-2 surface: /crew overlay live SSE, anchor_bash 5s auto-background (online followUp & offline Notice), ANCHOR_AUTOCONNECT opt-in', async t => {
  const r = rig(t)
  setupPi(t, r)
  const ui = stub(r)
  const { mate } = await r.setup()
  // Bare session_start stays passive when ANCHOR_AUTOCONNECT is unset
  await ui.handlers.get('session_start')({}, ui.ctx)
  assert.equal(ui.status.length, 0)
  assert.deepEqual([...ui.active], ['read'])
  assert.equal(ui.handlers.get('before_agent_start')({ systemPrompt: 'no-role' }), undefined)

  // Opt-in ANCHOR_AUTOCONNECT=1 with ANCHOR_TAKEOVER=1 connects on session_start (used only by `anchor open`)
  process.env.ANCHOR_AUTOCONNECT = '1'
  process.env.ANCHOR_TAKEOVER = '1'
  t.after(() => { delete process.env.ANCHOR_AUTOCONNECT; delete process.env.ANCHOR_TAKEOVER })
  await ui.handlers.get('session_start')({}, ui.ctx)
  await waitFor(() => ui.status.includes('◎ crew'))
  assert.ok(ui.tools.get('anchor_bash')[Symbol.for('sayori.pi-tool-display.v1')])

  // /crew opens interactive overlay via ctx.ui.custom and receives silent live SSE updates
  let overlayHandle
  let closeOverlay
  ui.ctx.ui.custom = async factory => new Promise(resolve => {
    closeOverlay = () => resolve(undefined)
    overlayHandle = factory({ requestRender: () => {} }, { fg: (_c, s) => s, bold: s => s }, {}, () => resolve(undefined))
  })
  ui.events.get('pi-cc:footer-right-click')({ keys: ['sayori'] })
  assert.equal(overlayHandle, undefined)
  ui.events.get('pi-cc:footer-right-click')({ keys: ['anchor'] })
  await waitFor(() => Boolean(overlayHandle))
  assert.equal(overlayHandle.state().inboxCount, 0)
  ok(await r.wire(mate, 'pending.open', { trackId, question: { kind: 'blocked', target: 'user', message: 'Check live SSE' } }))
  await waitFor(() => overlayHandle.state().inboxCount === 1)
  overlayHandle.handleInput('q')
  assert.match(ui.status.at(-1), /1 pending/)
  closeOverlay?.()
  await delay(10)

  // anchor_bash: fast inline command + auto-background online followUp + offline Notice fallback
  const bashTool = ui.tools.get('anchor_bash')
  assert.ok(bashTool)
  const fast = (await bashTool.execute('b1', { command: 'printf fast-ok', waitMs: 1000 })).details
  assert.equal(fast.status, 'completed')
  assert.equal(fast.output, 'fast-ok')

  const onlineBg = (await bashTool.execute('b2', { command: 'sleep 0.12; printf online-bg', waitMs: 40 })).details
  assert.equal(onlineBg.status, 'backgrounded')
  await waitFor(() => ui.messages.some(m => m.message.customType === 'anchor.background' && m.message.content.includes('online-bg')))

  const offlineBg = (await bashTool.execute('b3', { command: 'sleep 0.2; printf offline-bg', waitMs: 40 })).details
  assert.equal(offlineBg.status, 'backgrounded')
  await ui.command('release')
  assert.deepEqual([...ui.active], ['read'])
  await waitFor(async () => {
    const view = ok(await r.wire(r.operator, 'view'))
    return view.inbox.some(i => i.kind === 'Notice' && i.detail.notice.noticeId === `bg:${offlineBg.jobId}`)
  })
})
