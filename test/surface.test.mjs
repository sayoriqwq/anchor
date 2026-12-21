import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { runAutoBackground } from '../dist/surface/background.js'
import { executeBranch } from '../dist/surface/branch.js'
import {
  emptyGlobalConfig, findInitializedWorkspace, loadGlobalConfig, registerWorkspaceInConfig,
  resolveRolePreset, resolveWorkspaceAddress, saveGlobalConfig,
} from '../dist/surface/config.js'
import { createHerdrSurface } from '../dist/surface/herdr.js'
import { createAnchorOverlay } from '../dist/surface/overlay.js'
import { configured } from '../dist/managed/pi.js'
import { ok, rig } from './rig.mjs'

test('global config: private storage, presets, role defaults, cwd walk-up and managed bridge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'))
  const cfgDir = join(dir, 'config')
  const runtime = join(dir, 'runtime')
  const ws = join(dir, 'repo')
  const nested = join(ws, 'packages', 'sub')
  mkdirSync(join(ws, '.anchor'), { recursive: true })
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(ws, '.anchor', 'config.json'), JSON.stringify({ workspace: 'ws-uuid-1', name: 'demo' }))

  const prev = process.env.ANCHOR_CONFIG_DIR
  process.env.ANCHOR_CONFIG_DIR = cfgDir
  try {
    assert.deepEqual(loadGlobalConfig(), emptyGlobalConfig())
    const savedPath = saveGlobalConfig({
      presets: {
        fm: { host: 'pi', model: 'deepseek/deepseek-chat', thinking: 'medium', tools: 'coding' },
        mate: { host: 'pi', model: 'openai/gpt-4.1', thinking: 'high', tools: 'readonly' },
      },
      roles: { firstmate: 'fm', mate: 'mate' },
      allowModelNetwork: false,
      surface: { terminal: 'none' },
      workspaces: {},
    })
    assert.equal(statSync(savedPath).mode & 0o777, 0o600)
    assert.equal(statSync(cfgDir).mode & 0o777, 0o700)

    registerWorkspaceInConfig('demo', ws)
    const loaded = loadGlobalConfig()
    assert.equal(loaded.workspaces.demo, realpathSync(ws))
    assert.equal(findInitializedWorkspace(nested), realpathSync(ws))
    assert.equal(resolveWorkspaceAddress('@demo'), realpathSync(ws))

    const fmProfile = resolveRolePreset(loaded, 'firstmate')
    assert.equal(fmProfile.preset, 'fm')
    assert.equal(fmProfile.model, 'deepseek/deepseek-chat')
    assert.equal(fmProfile.thinking, 'medium')
    assert.throws(() => resolveRolePreset(loaded, 'mate', { preset: 'nonexistent' }))

    // Managed Pi driver falls back to global config.json when managed.json is absent
    mkdirSync(runtime, { mode: 0o700 })
    const makeDriver = configured(runtime)
    assert.ok(makeDriver, 'configured(runtime) should resolve presets from global config.json')
    const driver = makeDriver(realpathSync(ws), join(runtime, 'control.sock'))
    const resolved = driver.resolve({})
    assert.equal(resolved.preset, 'mate')
    assert.equal(resolved.model, 'openai/gpt-4.1')
  } finally {
    if (prev === undefined) delete process.env.ANCHOR_CONFIG_DIR
    else process.env.ANCHOR_CONFIG_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('herdr surface: disabled mode executes zero probes; enabled mode sends exact CLI flags', async () => {
  let called = 0
  const spy = async () => { called++; return { stdout: '{}', stderr: '' } }
  const off = createHerdrSurface({ terminal: 'none' }, spy)
  assert.equal(off.enabled, false)
  assert.deepEqual(await off.status(), { enabled: false, available: false, reason: 'disabled' })
  assert.equal(await off.notify('t', 'b', 'request'), false)
  assert.equal((await off.openTab({ workspaceLabel: 'w', tabLabel: 't', cwd: '/tmp', command: ['pi'] })).ok, false)
  assert.equal(await off.focusTab('tab-1'), false)
  assert.equal(await off.closeTab('tab-1'), false)
  assert.equal(called, 0, 'disabled Herdr surface must perform ZERO probes or commands')

  const calls = []
  const fake = async args => {
    calls.push([...args])
    if (args[0] === 'status') return { stdout: JSON.stringify({ running: true, socket: '/tmp/herdr.sock' }), stderr: '' }
    if (args[0] === 'api') return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: 'ws-1', label: 'firstmate' }] } } }), stderr: '' }
    if (args[0] === 'tab' && args[1] === 'create') return { stdout: JSON.stringify({ result: { tab: { tab_id: 'tab-9' }, root_pane: { pane_id: 'pane-9' } } }), stderr: '' }
    return { stdout: '{}', stderr: '' }
  }
  const on = createHerdrSurface({ terminal: 'herdr', herdrSession: 'dev' }, fake)
  assert.equal(on.enabled, true)
  const st = await on.status()
  assert.equal(st.available, true)
  assert.equal(st.socket, '/tmp/herdr.sock')
  assert.equal(await on.notify('Anchor Inbox', '2 request item(s)', 'request'), true)
  const opened = await on.openTab({
    workspaceLabel: 'firstmate', tabLabel: 'anchor:demo', cwd: '/tmp/ws',
    command: ['pi', '-e', '/tmp/anchor'], env: { ANCHOR_AUTOCONNECT: '1' }, focus: false,
  })
  assert.deepEqual(opened, { ok: true, workspaceId: 'ws-1', tabId: 'tab-9', paneId: 'pane-9' })
  assert.equal(await on.focusTab('tab-9'), true)
  assert.equal(await on.closeTab('tab-9'), true)

  assert.deepEqual(calls[1], ['notification', 'show', '--body', '2 request item(s)', '--sound', 'request', 'Anchor Inbox'])
  assert.ok(calls[3].includes('--no-focus'))
  assert.ok(calls[3].includes('ANCHOR_AUTOCONNECT=1'))
  assert.deepEqual(calls[4], ['pane', 'run', 'pane-9', 'pi', '-e', '/tmp/anchor'])
})

test('interactive TUI overlay: Inbox/Now ordering, keyboard navigation, refresh and live SSE update', async () => {
  const sampleView = {
    workspace: 'ws-1', daemonId: 'd-1', degraded: null, role: 'firstmate', station: { _tag: 'Firstmate' },
    lease: { holder: 'one', generation: 1, presence: { state: 'idle' } },
    inbox: [
      { kind: 'Notice', id: 'n1', level: 'info', detail: { notice: { noticeId: 'n1', kind: 'bg-exit', summary: 'Build finished', evidence: 'log:1' } } },
      { kind: 'Pending', id: 'p1', level: 'request', detail: { trackId: 't-active', pendingId: 'p1', question: { kind: 'blocked', target: 'user', message: 'Approve port?' } } },
      { kind: 'Return', id: 'r1', level: 'done', detail: { trackId: 't-done', returnId: 'r1', reportEventId: 'ev1', message: 'Feature ready' } },
    ],
    now: [
      { trackId: 't-parked', title: 'Parked idea', status: 'parked', lifetime: 'standing', generation: 0, assignment: null, connection: 'none', presence: { state: 'unknown' }, waiting: [], review: [] },
      { trackId: 't-done', title: 'Completed task', status: 'done', lifetime: 'one_shot', generation: 1, assignment: { mode: 'companion', host: 'codex', generation: 1 }, connection: 'offline', presence: { state: 'offline' }, waiting: [], review: [] },
      { trackId: 't-active', title: 'Active track', status: 'active', lifetime: 'one_shot', generation: 1, assignment: { mode: 'managed', host: 'pi', generation: 1 }, connection: 'degraded', presence: { state: 'unhealthy' }, waiting: [], review: [] },
    ],
    deliveries: [], cleanup: [],
  }
  let renders = 0
  let closed = false
  const selected = []
  const overlay = createAnchorOverlay({
    initialView: sampleView,
    requestRender: () => { renders++ },
    onClose: () => { closed = true },
    onRefresh: async () => ({ ...sampleView, inbox: [] }),
    onSelectTrack: id => { selected.push(id); return `Selected ${id}` },
  })

  // Inbox opens first (Pending + Return ordered above Notice + managed anomaly)
  const frame1 = overlay.render(90).join('\n')
  assert.ok(frame1.indexOf('Pending/request') < frame1.indexOf('Notice/bg-exit'))
  assert.ok(frame1.includes('Anomaly/managed'))
  assert.equal(overlay.state().tab, 'inbox')
  assert.equal(overlay.state().inboxCount, 4)

  // Enter selects first Inbox item's trackId; j moves cursor; Tab switches to Now (active -> done -> parked)
  overlay.handleInput('\r')
  await delay(10)
  assert.deepEqual(selected, ['t-active'])
  overlay.handleInput('j')
  assert.equal(overlay.state().cursor, 1)
  overlay.handleInput('\t')
  assert.equal(overlay.state().tab, 'now')
  const nowFrame = overlay.render(90).join('\n')
  assert.ok(nowFrame.indexOf('t-active') < nowFrame.indexOf('t-done'))
  assert.ok(nowFrame.indexOf('t-done') < nowFrame.indexOf('t-parked'))

  // Async refresh + live SSE updateView + Esc close
  overlay.handleInput('r')
  await delay(10)
  assert.equal(overlay.state().inboxCount, 1) // anomaly remains from Now
  overlay.updateView({ ...sampleView, now: [], inbox: [] })
  assert.equal(overlay.state().inboxCount, 0)
  assert.equal(overlay.state().nowCount, 0)
  overlay.handleInput('\x1b')
  assert.equal(closed, true)
  assert.ok(renders >= 5)
})

test('zero-model /branch: forks real Pi JSONL, cleans temp copy on cancel, never mutates ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'branch-'))
  const ws = join(dir, 'ws')
  const sessDir = join(dir, 'sessions')
  mkdirSync(ws, { recursive: true })
  mkdirSync(sessDir, { recursive: true })
  try {
    const sm = SessionManager.create(ws, sessDir)
    sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Let us discuss cache eviction' }], timestamp: Date.now() })
    sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Sure, here are the tradeoffs.' }], timestamp: Date.now() })
    sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Actually tangent: how does SQLite WAL behave?' }], timestamp: Date.now() })
    const branchDir = join(ws, '.anchor', 'sessions', 'branches')

    // 1) Containerless cancel removes temp branched copy
    let navCalls = 0
    const ctxCancel = {
      cwd: ws, hasUI: true, sessionManager: sm,
      ui: { confirm: async () => false },
      navigateTree: async () => { navCalls++; return { cancelled: false } },
    }
    const cancelled = await executeBranch({
      rawArgs: 'SQLite WAL tangent',
      ctx: ctxCancel,
      workspaceRoot: ws,
      originStation: 'firstmate',
      herdr: createHerdrSurface({ terminal: 'none' }),
    })
    assert.equal(cancelled.ok, false)
    assert.equal(navCalls, 0)
    assert.equal(existsSync(branchDir) && readFileSync !== undefined, true)
    assert.deepEqual(existsSync(branchDir) ? (await import('node:fs')).readdirSync(branchDir) : [], [])

    // 2) Confirmed trim creates durable Context-Only branch with anchor.focus & anchor.branch entries
    const ctxOk = {
      cwd: ws, hasUI: true, sessionManager: sm,
      ui: { confirm: async () => true },
      navigateTree: async () => { navCalls++; return { cancelled: false } },
    }
    const branched = await executeBranch({
      rawArgs: 'SQLite WAL tangent',
      ctx: ctxOk,
      workspaceRoot: ws,
      originStation: 'firstmate',
      herdr: createHerdrSurface({ terminal: 'none' }),
    })
    assert.equal(branched.ok, true)
    assert.equal(navCalls, 1)
    assert.ok(branched.sessionFile && existsSync(branched.sessionFile))
    const raw = readFileSync(branched.sessionFile, 'utf8')
    assert.match(raw, /"customType":"anchor\.focus"/)
    assert.match(raw, /"authority":"Context-Only"/)

    // 3) --keep with Herdr enabled skips navigateTree and opens tab
    const herdrCalls = []
    const herdrMock = createHerdrSurface({ terminal: 'herdr' }, async args => {
      herdrCalls.push(args)
      if (args[0] === 'api') return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [] } } }), stderr: '' }
      if (args[0] === 'workspace') return { stdout: JSON.stringify({ result: { workspace: { workspace_id: 'w1' }, tab: { tab_id: 't1' }, root_pane: { pane_id: 'p1' } } }), stderr: '' }
      return { stdout: '{}', stderr: '' }
    })
    const kept = await executeBranch({
      rawArgs: '--keep Quick architecture check',
      ctx: ctxOk,
      workspaceRoot: ws,
      originStation: 'firstmate',
      herdr: herdrMock,
    })
    assert.equal(kept.ok, true)
    assert.equal(kept.openedInTab, true)
    assert.equal(navCalls, 1, '--keep must not trim original session')
    assert.ok(herdrCalls.some(a => a[0] === 'pane' && a[1] === 'run' && a.includes('--session')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('5s auto-background command: fast inline completion, online callback and offline Wire Notice fallback', async t => {
  const r = rig(t)
  const { w } = await r.setup()

  // 1) Fast command completes inline
  const fast = await runAutoBackground({
    command: 'printf "inline-ok"',
    cwd: r.root, workspaceRoot: r.root, workspaceId: w.workspace, socketPath: r.socketPath,
    waitMs: 1000, isActive: () => true, onActiveExit: () => { throw new Error('should not background') },
  })
  assert.equal(fast.status, 'completed')
  assert.equal(fast.exitCode, 0)
  assert.equal(fast.output, 'inline-ok')

  // 2) Slow command detaches after waitMs and invokes onActiveExit while Firstmate is online
  let activeReceipt
  const bgOnline = await runAutoBackground({
    command: 'sleep 0.15; printf "bg-online-done"',
    cwd: r.root, workspaceRoot: r.root, workspaceId: w.workspace, socketPath: r.socketPath,
    waitMs: 40, isActive: () => true,
    onActiveExit: receipt => { activeReceipt = receipt },
  })
  assert.equal(bgOnline.status, 'backgrounded')
  for (let i = 0; i < 60 && !activeReceipt; i++) await delay(25)
  assert.ok(activeReceipt, 'online active exit callback did not fire')
  assert.equal(activeReceipt.exitCode, 0)
  assert.match(activeReceipt.tail, /bg-online-done/)
  assert.ok(existsSync(activeReceipt.logPath))

  // 3) Slow command when Firstmate is offline/rotated emits unprivileged Wire Notice into real Anchor Inbox
  let noticeDelivered
  const bgOffline = await runAutoBackground({
    command: 'sleep 0.15; printf "bg-offline-done"',
    cwd: r.root, workspaceRoot: r.root, workspaceId: w.workspace, socketPath: r.socketPath,
    waitMs: 40, isActive: () => false,
    onActiveExit: () => { throw new Error('offline must not call onActiveExit') },
    onNoticeFallback: (_receipt, delivered) => { noticeDelivered = delivered },
  })
  assert.equal(bgOffline.status, 'backgrounded')
  for (let i = 0; i < 80 && noticeDelivered === undefined; i++) await delay(25)
  assert.equal(noticeDelivered, true, 'offline background exit must emit Notice over Wire')

  const view = ok(await r.wire(r.operator, 'view'))
  const notice = view.inbox.find(item => item.kind === 'Notice' && item.detail.notice.noticeId === `bg:${bgOffline.jobId}`)
  assert.ok(notice, 'Background Notice did not land in Anchor Inbox')
  assert.equal(notice.detail.notice.kind, 'background-exit')
})
