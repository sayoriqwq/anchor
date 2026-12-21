import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { configured } from '../dist/managed/pi.js'
import anchor from '../dist/pi/index.js'
import { loadGlobalConfig, saveGlobalConfig } from '../dist/surface/config.js'
import { createHerdrSurface } from '../dist/surface/herdr.js'
import { openStation } from '../dist/surface/launch.js'
import { launchInteractiveMate, readInteractiveSession, setAgyConversationId } from '../dist/surface/mate.js'
import { ok, rig } from './rig.mjs'

const bin = fileURLToPath(new URL('../bin/anchor', import.meta.url))

function runBin(env, args, cwd) {
  return execFileSync(bin, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 15_000,
  })
}

test('interactive pi Mate: reuses real user Pi auth, opens opt-in Herdr --no-focus tab, runs scoped Pi Mate mode, and resumes exact JSONL', async t => {
  const r = rig(t)
  const { fm } = await r.setup()
  ok(await r.wire(fm, 'track.open', { trackId: 'pi-live', title: 'Interactive Pi Track', status: 'active', lifetime: 'one_shot' }))

  const cfgDir = join(r.base, 'cfg')
  process.env.ANCHOR_CONFIG_DIR = cfgDir
  t.after(() => { delete process.env.ANCHOR_CONFIG_DIR })

  saveGlobalConfig({
    presets: {
      'pi-mate': { host: 'pi', model: 'deepseek/deepseek-chat', mode: 'interactive', thinking: 'high' },
      'agy-mate': { host: 'agy', model: 'gemini-neon', mode: 'interactive', effort: 'xhigh' },
    },
    roles: { firstmate: 'pi-mate', mate: 'pi-mate' },
    allowModelNetwork: false,
    surface: { terminal: 'herdr' },
    workspaces: {},
  })

  // Daemon's headless managed/pi.ts bridge must tolerate agy presets in global config.json cleanly
  const makeDriver = configured(r.runtime)
  assert.ok(makeDriver)
  const resolvedHeadless = makeDriver(realpathSync(r.root), r.socketPath).resolve({ preset: 'pi-mate' })
  assert.equal(resolvedHeadless.host, 'pi')
  assert.equal(resolvedHeadless.model, 'deepseek/deepseek-chat')

  // Opt-in Herdr tab launch (mocked runner, zero real Herdr calls)
  const herdrTabs = []
  const fakeHerdr = {
    enabled: true,
    status: async () => ({ enabled: true, available: true, socket: '/tmp/mock.sock' }),
    notify: async () => true,
    focusTab: async () => true,
    closeTab: async () => true,
    openTab: async spec => {
      herdrTabs.push(spec)
      return { ok: true, workspaceId: `ws-${spec.workspaceLabel}`, tabId: 'tab-pi-1', paneId: 'pane-pi-1' }
    },
  }

  const dispatched = await launchInteractiveMate({
    kind: 'dispatch',
    trackId: 'pi-live',
    workspace: r.root,
    runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: (await import('node:fs')).readFileSync(r.operator.file, 'utf8') },
    config: loadGlobalConfig(),
    preset: 'pi-mate',
    herdr: fakeHerdr,
  })
  assert.equal(dispatched.ok, true)
  assert.equal(dispatched.host, 'pi')
  assert.equal(dispatched.generation, 1)
  assert.equal(dispatched.herdr?.tabId, 'tab-pi-1')
  assert.equal(herdrTabs.length, 1)
  assert.equal(herdrTabs[0].workspaceLabel, 'pi-live')
  assert.equal(herdrTabs[0].tabLabel, 'mate:pi-live [pi]')
  assert.equal(herdrTabs[0].focus, false, 'Delegated Mate tab must use --no-focus')
  assert.ok(herdrTabs[0].command.includes('--session'))
  assert.ok(herdrTabs[0].command.includes('deepseek/deepseek-chat'))
  assert.ok(herdrTabs[0].command.includes('--thinking'))
  assert.equal(herdrTabs[0].env.ANCHOR_ROLE, 'mate')
  assert.equal(herdrTabs[0].env.ANCHOR_TRACK, 'pi-live')
  assert.equal(herdrTabs[0].env.ANCHOR_AUTOCONNECT, '1')
  assert.equal(herdrTabs[0].env.PI_CODING_AGENT_DIR, undefined, 'Interactive pi Mate must reuse real user ~/.pi/agent unless piAgentDir is explicitly set')
  assert.equal(statSync(dispatched.sessionRecordPath).mode & 0o777, 0o600)

  // Verify Pi extension Mate mode (scoped interactive-mate tools only, live presence heartbeat, no Firstmate tools)
  const savedMateEnv = {}
  for (const [k, v] of Object.entries(herdrTabs[0].env)) {
    savedMateEnv[k] = process.env[k]
    process.env[k] = v
  }
  try {
    const mateTools = new Map()
    const mateHandlers = new Map()
    const mateStatus = []
    const mateCtx = {
      hasUI: true,
      sessionManager: { getEntries: () => [] },
      ui: { setStatus: (_k, v) => mateStatus.push(v), setWidget: () => {}, notify: () => {} },
    }
    anchor({
      registerCommand: () => {},
      registerTool: def => mateTools.set(def.name, def),
      on: (name, fn) => mateHandlers.set(name, fn),
      appendEntry: () => {},
      sendMessage: () => {},
    })
    assert.equal(mateTools.has('anchor_report'), true)
    assert.equal(mateTools.has('anchor_mailbox_pull'), true)
    assert.equal(mateTools.has('anchor_return'), true)
    assert.equal(mateTools.has('anchor_tell'), false, 'Mate must not receive Firstmate anchor_tell tool')
    assert.equal(mateTools.has('anchor_bash'), false, 'Mate must not receive Firstmate anchor_bash tool')
    assert.equal(mateTools.has('anchor_approval_grant'), false)
    mateHandlers.get('session_start')({}, mateCtx)
    assert.equal(mateStatus.at(-1), 'mate:pi-live@g1')
    // Interactive Pi Mate can pull its own Brief directly via anchor_mailbox_pull tool
    const pulled = (await mateTools.get('anchor_mailbox_pull').execute('p1', {})).details.result
    assert.equal(pulled.queue[0]._tag, 'Brief')
    for (let i = 0; i < 40; i++) {
      const snap = ok(await r.wire(r.operator, 'view'))
      const row = snap.now.find(x => x.trackId === 'pi-live')
      if (row?.presence?.state === 'idle') break
      await delay(20)
    }
    assert.equal(ok(await r.wire(r.operator, 'view')).now.find(x => x.trackId === 'pi-live').presence.state, 'idle')
  } finally {
    for (const [k, v] of Object.entries(savedMateEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  // Resume fails closed when JSONL file does not exist yet; succeeds cleanly once JSONL exists (with Herdr disabled = zero probes)
  let zeroProbeCalls = 0
  const herdrOff = createHerdrSurface({ terminal: 'none' }, async () => { zeroProbeCalls++; return { stdout: '{}', stderr: '' } })
  const opSecret = (await import('node:fs')).readFileSync(r.operator.file, 'utf8')
  await assert.rejects(launchInteractiveMate({
    kind: 'resume', trackId: 'pi-live', workspace: r.root, runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret }, config: loadGlobalConfig(), herdr: herdrOff,
  }), err => err?.code === 'NO_SESSION_REFERENCE')

  writeFileSync(dispatched.sessionFile, '{"type":"session","version":3,"id":"s1"}\n', { mode: 0o600 })
  const localCalls = []
  const resumed = await launchInteractiveMate({
    kind: 'resume', trackId: 'pi-live', workspace: r.root, runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret }, config: loadGlobalConfig(), herdr: herdrOff,
    runLocal: (cmd, args, opts) => { localCalls.push({ cmd, args, opts }); return { status: 0 } },
  })
  assert.equal(resumed.ok, true)
  assert.equal(zeroProbeCalls, 0, 'Disabled Herdr must perform ZERO probes on interactive pi resume')
  assert.equal(localCalls.length, 1)
  assert.equal(localCalls[0].cmd, 'pi')
  assert.ok(localCalls[0].args.includes('--session'))
  assert.ok(localCalls[0].args.includes(dispatched.sessionFile))
})

test('interactive agy Mate: zero Herdr conversationId probing, CreateConversation + anchor session set persistence, --no-focus tab and handover', async t => {
  const r = rig(t)
  const { fm } = await r.setup()
  ok(await r.wire(fm, 'track.open', { trackId: 'agy-1', title: 'Agy Track A', status: 'active', lifetime: 'one_shot' }))
  ok(await r.wire(fm, 'track.open', { trackId: 'agy-2', title: 'Agy Track B', status: 'active', lifetime: 'one_shot' }))

  const cfgDir = join(r.base, 'cfg')
  process.env.ANCHOR_CONFIG_DIR = cfgDir
  process.env.ANCHOR_RUNTIME = r.runtime
  t.after(() => { delete process.env.ANCHOR_CONFIG_DIR; delete process.env.ANCHOR_RUNTIME })

  saveGlobalConfig({
    presets: {
      'agy-xhigh': { host: 'agy', model: 'gemini-neon', mode: 'interactive', effort: 'xhigh' },
      'pi-mate': { host: 'pi', model: 'deepseek/deepseek-chat', mode: 'interactive', thinking: 'medium' },
    },
    roles: { firstmate: 'pi-mate', mate: 'agy-xhigh' },
    allowModelNetwork: false,
    surface: { terminal: 'herdr' },
    workspaces: {},
  })

  // Track 1: Pre-allocated agy conversation via ConversationService creator + Herdr opt-in (--no-focus, zero snapshot/verify-agent probe!)
  const herdrCalls = []
  const herdrSpy = createHerdrSurface({ terminal: 'herdr' }, async args => {
    herdrCalls.push([...args])
    if (args[0] === 'api' && args[1] === 'snapshot') {
      return { stdout: JSON.stringify({ result: { snapshot: { workspaces: [] } } }), stderr: '' }
    }
    if (args[0] === 'workspace' && args[1] === 'create') {
      return { stdout: JSON.stringify({ result: { workspace: { workspace_id: 'w-agy-1' }, tab: { tab_id: 't-agy-1' }, root_pane: { pane_id: 'p-agy-1' } } }), stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  })

  const opSecret = (await import('node:fs')).readFileSync(r.operator.file, 'utf8')
  const launchedA = await launchInteractiveMate({
    kind: 'dispatch',
    trackId: 'agy-1',
    workspace: r.root,
    runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret },
    config: loadGlobalConfig(),
    preset: 'agy-xhigh',
    herdr: herdrSpy,
    createAgyConversation: async () => 'conv-agy-1111',
  })
  assert.equal(launchedA.host, 'agy')
  assert.equal(launchedA.conversationId, 'conv-agy-1111')
  assert.equal(launchedA.herdr?.tabId, 't-agy-1')
  assert.deepEqual(launchedA.command.slice(0, 8), [
    'agy', '--dangerously-skip-permissions', '--model', 'gemini-neon', '--effort', 'xhigh', '--conversation', 'conv-agy-1111',
  ])
  // Verify Herdr workspace create used --no-focus and NEVER queried pane agentSessionId after pane run
  const wsCreateIdx = herdrCalls.findIndex(c => c[0] === 'workspace' && c[1] === 'create')
  const paneRunIdx = herdrCalls.findIndex(c => c[0] === 'pane' && c[1] === 'run')
  assert.ok(wsCreateIdx >= 0 && paneRunIdx > wsCreateIdx)
  assert.ok(herdrCalls[wsCreateIdx].includes('--no-focus'))
  assert.equal(herdrCalls.slice(paneRunIdx + 1).length, 0, 'Must NEVER poll Herdr or inspect agentSessionId after launching agy')

  // Resume via openStation({ trackId: 'agy-1' }) passes exact --conversation conv-agy-1111
  const localResumed = []
  const openRes = await openStation({
    workspace: r.root,
    trackId: 'agy-1',
    herdr: createHerdrSurface({ terminal: 'none' }),
    runLocal: (cmd, args) => { localResumed.push([cmd, ...args]); return { status: 0 } },
  })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.host, 'agy')
  assert.deepEqual(localResumed[0], [
    'agy', '--dangerously-skip-permissions', '--model', 'gemini-neon', '--effort', 'xhigh', '--conversation', 'conv-agy-1111',
  ])

  // Handover agy-1 (gen 1) -> pi (gen 2) cleanly rotates key & session record
  const handed = await launchInteractiveMate({
    kind: 'handover',
    trackId: 'agy-1',
    workspace: r.root,
    runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret },
    config: loadGlobalConfig(),
    preset: 'pi-mate',
    takeoverBasis: 'hand over to interactive pi',
    herdr: createHerdrSurface({ terminal: 'none' }),
    runLocal: () => ({ status: 0 }),
  })
  assert.equal(handed.host, 'pi')
  assert.equal(handed.generation, 2)
  assert.equal(readInteractiveSession(r.root, 'agy-1').host, 'pi')

  // Track 2: Plain terminal agy launch (no ConversationService) -> fail-closed resume before record -> `anchor session set` -> resume succeeds
  const launchedB = await launchInteractiveMate({
    kind: 'dispatch',
    trackId: 'agy-2',
    workspace: r.root,
    runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret },
    config: loadGlobalConfig(),
    preset: 'agy-xhigh',
    herdr: createHerdrSurface({ terminal: 'none' }),
    createAgyConversation: async () => undefined,
    runLocal: () => ({ status: 0 }),
  })
  assert.equal(launchedB.conversationId, undefined)
  assert.ok(launchedB.command.some(a => a.includes('anchor session set agy-2 --conversation "$ANTIGRAVITY_CONVERSATION_ID"')))

  await assert.rejects(launchInteractiveMate({
    kind: 'resume', trackId: 'agy-2', workspace: r.root, runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret }, config: loadGlobalConfig(),
    herdr: createHerdrSurface({ terminal: 'none' }),
  }), err => err?.code === 'NO_SESSION_REFERENCE')

  const recorded = setAgyConversationId(r.root, 'agy-2', 'conv-agy-2222')
  assert.equal(recorded.conversationId, 'conv-agy-2222')
  const resumedB = []
  await launchInteractiveMate({
    kind: 'resume', trackId: 'agy-2', workspace: r.root, runtime: r.runtime,
    access: { socketPath: r.socketPath, secret: opSecret }, config: loadGlobalConfig(),
    herdr: createHerdrSurface({ terminal: 'none' }),
    runLocal: (cmd, args) => { resumedB.push([cmd, ...args]); return { status: 0 } },
  })
  assert.ok(resumedB[0].includes('--conversation') && resumedB[0].includes('conv-agy-2222'))
})

test('CLI end-to-end: config preset set --host agy|pi, dispatch/handover/open --track and session set/get', async () => {
  const base = mkdtempSync(join(tmpdir(), 'cli-mates-'))
  const runtime = join(base, 'rt')
  const cfgDir = join(base, 'cfg')
  const ws = join(base, 'ws')
  mkdirSync(ws, { recursive: true })
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: base, TMPDIR: base, ANCHOR_RUNTIME: runtime, ANCHOR_CONFIG_DIR: cfgDir, PI_OFFLINE: '1',
  }
  let pid
  try {
    const pAgy = JSON.parse(runBin(env, ['config', 'preset', 'set', 'agy-review', '--host', 'agy', '--model', 'gemini-neon', '--effort', 'xhigh'], base))
    assert.equal(pAgy.config.host, 'agy')
    assert.equal(pAgy.config.mode, 'interactive')
    assert.equal(pAgy.config.effort, 'xhigh')

    assert.throws(() => runBin(env, ['config', 'preset', 'set', 'bad-agy', '--host', 'agy', '--model', 'gemini-neon', '--mode', 'headless'], base))

    const pPi = JSON.parse(runBin(env, ['config', 'preset', 'set', 'pi-dev', '--host', 'pi', '--model', 'deepseek/deepseek-chat', '--mode', 'interactive', '--thinking', 'high'], base))
    assert.equal(pPi.config.host, 'pi')
    assert.equal(pPi.config.mode, 'interactive')
    runBin(env, ['config', 'role', 'set', 'mate', 'agy-review'], base)

    runBin(env, ['init', ws, '--name', 'mates'], base)
    pid = JSON.parse(runBin(env, ['doctor', '--json'], ws)).daemon.pid
    runBin(env, ['track', 'open', 'm1', '--title', 'Agy CLI Track', '--operator', '--json'], ws)

    const dryAgy = JSON.parse(runBin(env, ['dispatch', 'm1', '--preset', 'agy-review', '--dry-run', '--operator', '--json'], ws))
    assert.equal(dryAgy.mode, 'interactive')
    assert.equal(dryAgy.host, 'agy')
    assert.ok(dryAgy.command.includes('--dangerously-skip-permissions'))
    assert.ok(dryAgy.command.includes('--effort') && dryAgy.command.includes('xhigh'))

    // Actual interactive agy dispatch in non-TTY mode (binds Wire + persists session record)
    const boundAgy = JSON.parse(runBin(env, ['dispatch', 'm1', '--preset', 'agy-review', '--operator', '--json'], ws))
    assert.equal(boundAgy.ok, true)
    assert.equal(boundAgy.generation, 1)
    assert.ok(existsSync(boundAgy.sessionRecordPath))

    // Persist conversation ID explicitly via CLI `anchor session set` & inspect via `anchor session get`
    const setRes = JSON.parse(runBin(env, ['session', 'set', 'm1', '--conversation', 'conv-cli-777', '--json'], ws))
    assert.equal(setRes.conversationId, 'conv-cli-777')
    const getRes = JSON.parse(runBin(env, ['session', 'get', 'm1'], ws))
    assert.equal(getRes.conversationId, 'conv-cli-777')

    // `anchor open --track m1 --dry-run` plans exact agy --conversation resume
    const dryResume = JSON.parse(runBin(env, ['open', '--track', 'm1', '--dry-run', '--json'], ws))
    assert.equal(dryResume.host, 'agy')
    assert.ok(dryResume.command.includes('--conversation') && dryResume.command.includes('conv-cli-777'))

    // `anchor handover m1 --basis "switch to pi" --preset pi-dev --dry-run` plans interactive pi handover
    const dryHandover = JSON.parse(runBin(env, ['handover', 'm1', '--basis', 'switch to pi', '--preset', 'pi-dev', '--dry-run', '--operator', '--json'], ws))
    assert.equal(dryHandover.host, 'pi')
    assert.equal(dryHandover.generation, 2)
    assert.ok(dryHandover.command.includes('--session'))

    runBin(env, ['daemon', 'stop'], ws)
    pid = undefined
  } finally {
    if (pid) { try { process.kill(pid, 'SIGTERM') } catch {} }
    rmSync(base, { recursive: true, force: true })
  }
})
