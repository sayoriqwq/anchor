import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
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
import { createAnchorOverlay, navigateStation } from '../dist/surface/overlay.js'
import { crewBadge } from '../dist/pi/crew.js'
import { configured } from '../dist/managed/pi.js'
import { ok, rig } from './rig.mjs'
import { terminal } from './terminal.mjs'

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
  assert.equal(await off.metadata('pane-1', 'test'), false)
  assert.equal(await off.focusStation('firstmate'), false)
  assert.equal(await off.inspect({}), 'unknown')
  assert.equal(called, 0, 'disabled Herdr surface must perform ZERO probes or commands')

  const { calls, surface: on, workspaces, panes } = terminal()
  workspaces.push({ workspace_id: 'ws-1', label: 'firstmate' })
  assert.equal(on.enabled, true)
  const st = await on.status()
  assert.equal(st.available, true)
  assert.equal(st.socket, '/tmp/herdr.sock')
  assert.equal(await on.notify('Anchor Inbox', '2 request item(s)', 'request'), true)
  const opened = await on.openTab({
    workspaceLabel: 'firstmate', tabLabel: 'anchor:demo', cwd: '/tmp/ws',
    command: ['pi', '-e', '/tmp/anchor'], env: { ANCHOR_AUTOCONNECT: '1' }, focus: false,
  })
  assert.equal(opened.workspaceId, 'ws-1')
  assert.equal(await on.focusStation('anchor:demo'), true)
  panes.push({ ...panes[0], pane_id: 'split' })
  await assert.rejects(on.release(opened), /UNOWNED_HANDLE/)
  panes.pop()
  await on.release(opened)

  assert.deepEqual(calls[1], ['notification', 'show', '--body', '2 request item(s)', '--sound', 'request', 'Anchor Inbox'])
  assert.ok(calls[3].includes('--no-focus'))
  assert.ok(calls[3].includes('ANCHOR_AUTOCONNECT=1'))
  assert.deepEqual(calls[4], ['agent', 'start', opened.name, '--kind', 'pi', '--pane', 'p1', '--', '-e', '/tmp/anchor'])
})

test('Herdr: silent metadata set/clear keeps the station, failed metadata still aborts launch', async () => {
  const port = terminal()
  const spec = { workspaceLabel: 'firstmate', tabLabel: 'demo', cwd: '/tmp', command: ['pi'] }
  const opened = await port.surface.openTab(spec)
  assert.equal(opened.ok, true, opened.reason)
  assert.equal(port.agents[0].display_agent, 'demo')
  assert.equal(await port.surface.metadata(opened.paneId), true)
  assert.equal(port.agents[0].display_agent, null)
  assert.deepEqual(port.calls.filter(args => args[1] === 'report-metadata'), [
    ['pane', 'report-metadata', opened.paneId, '--source', 'anchor', '--display-agent', 'demo'],
    ['pane', 'report-metadata', opened.paneId, '--source', 'anchor', '--clear-display-agent'],
  ])
  port.failMetadata = true
  assert.equal(await port.surface.metadata(opened.paneId), false)
  const failed = await port.surface.openTab(spec)
  assert.equal(failed.ok, false)
  assert.match(failed.reason, /Cannot mark Herdr station/)
  assert.deepEqual(port.panes.map(p => p.pane_id), [opened.paneId])
})

test('Herdr: only metadata accepts empty output, never diagnostics or malformed replies', async () => {
  const surface = (stdout, stderr = '') => createHerdrSurface({ terminal: 'herdr' }, async () => ({ stdout, stderr }))
  assert.equal(await surface('').metadata('p', 'demo'), true)
  assert.equal(await surface('').focusTab('t'), false)
  assert.equal(await surface('').notify('title', 'body', 'request'), false)
  assert.equal(await surface('', 'failure').metadata('p'), false)
  assert.equal(await surface('not json').metadata('p'), false)
  assert.equal(await surface('{"error":{"code":"no_pane"}}').metadata('p'), false)
  assert.equal(await surface('{"result":{},"error":{}}').metadata('p'), false)
  assert.equal(await surface('{"result":{"type":"ok"}}').metadata('p'), true)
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

test('Pi TUI cell widths for CJK and emoji, badge counts, Enter navigates one verified tab or gives a relay', async () => {
  const { visibleWidth } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('@earendil-works/pi-tui')
  const port = terminal()
  const track = { trackId: 'demo', title: '中文宽字符：工作区 🍁 👩‍💻 é 恢复与交棒'.repeat(6), status: 'active', lifetime: 'standing',
    resource: 'r1', connection: 'bound', assignment: { generation: 3, mode: 'managed', host: 'pi', launchMode: 'interactive' },
    presence: { state: 'idle' }, progress: { report: { coverage: [{ scope: 'Outside', subject: '未授权部署', done: false }] } } }
  const view = { workspace: 'w', daemonId: 'd', role: 'firstmate', degraded: null, station: { _tag: 'Firstmate' },
    lease: null, inbox: [], now: [track], cleanup: [], deliveries: [] }
  const read = async () => view
  const ctx = { ui: { theme: { fg: (color, text) => `${color}:${text}` } } }
  assert.equal(crewBadge(ctx, view), 'accent:◎ crew · error:1 alert')
  const name = 'demo / mate'
  const argv = ['--session', '/tmp/文 档 (x) `a`\n2) "$f"']
  const tab = await port.surface.openTab({ workspaceLabel: 'demo', tabLabel: name, display: name, resource: 'r1',
    command: ['pi', ...argv], cwd: '/tmp/space here' })
  assert.deepEqual(port.tabs[0].argv, argv)
  assert.equal(port.calls.some(a => a[1] === 'focus'), false)
  const overlay = createAnchorOverlay({ initialView: view, requestRender() {}, onClose() {},
    onSelectTrack: id => navigateStation(id, read, port.surface) })
  assert.match(overlay.render(80).join('\n'), /Outside.*未授权部署/)
  overlay.handleInput('\t')
  for (const width of [3, 4, 17, 39, 79, 80, 81, 120]) {
    for (const line of overlay.render(width)) assert.equal(visibleWidth(line), width, line)
  }
  overlay.handleInput('\r'); overlay.handleInput('\r'); await delay(15)
  assert.deepEqual(port.calls.filter(a => a[1] === 'focus'), [['tab', 'focus', tab.tabId]])
  track.presence.state = 'suspended'
  let resumes = 0
  await navigateStation('demo', read, port.surface, async g => { assert.equal(g, 3); resumes++; track.presence.state = 'idle' })
  assert.equal(resumes, 1)
  track.resource = 'stale'
  assert.match(await navigateStation('demo', read, port.surface), /no verified tab/)
  track.assignment.mode = 'companion'
  assert.match(await navigateStation('demo', read, port.surface), /anchor mailbox pull/)
  port.agents.push({ ...port.agents[0] })
  assert.equal(await port.surface.inspect(tab), 'unknown')
  await assert.rejects(port.surface.release(tab), /UNOWNED_HANDLE/)
  port.agents.pop(); port.agents[0].name = 'replacement'
  await assert.rejects(port.surface.release(tab), /UNOWNED_HANDLE/)
  assert.equal(port.panes.length, 1)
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
    const { calls: herdrCalls, surface: herdrMock } = terminal()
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
    assert.ok(herdrCalls.some(a => a[0] === 'agent' && a[1] === 'start' && a.includes('--session')))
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
