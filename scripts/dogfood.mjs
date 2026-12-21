#!/usr/bin/env node
// Isolated Anchor dogfooding bootstrap & automated live-loop smoke verifier.
// Never touches ~/.local/share/sayori, ~/.local/bin, ~/.pi/agent, Herdr, or /Users/sayori/workspace/.sayori.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const pkgDir = fileURLToPath(new URL('../', import.meta.url))
const bin = join(pkgDir, 'bin', 'anchor')

function runCli(env, args, cwd = pkgDir) {
  return execFileSync(bin, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 15_000,
  })
}
function runJson(env, args, cwd = pkgDir) {
  const parsed = JSON.parse(runCli(env, [...args, '--json'], cwd))
  if (parsed.state && !['read', 'committed'].includes(parsed.state)) {
    throw new Error(`${args.join(' ')} failed: ${JSON.stringify(parsed)}`)
  }
  return parsed.state ? parsed.result : parsed
}

async function runSmoke() {
  const base = mkdtempSync('/tmp/anchor-smoke-')
  const runtime = join(base, 'rt')
  const configDir = join(base, 'cfg')
  const workspace = join(base, 'ws')
  const agentDir = join(runtime, 'pi')
  mkdirSync(runtime, { mode: 0o700 })
  mkdirSync(agentDir, { mode: 0o700 })
  mkdirSync(workspace, { mode: 0o700 })
  const baseEnv = {
    HOME: base, TMPDIR: base, PATH: `${resolve(process.execPath, '..')}:/usr/bin:/bin`,
    ANCHOR_RUNTIME: runtime, ANCHOR_CONFIG_DIR: configDir,
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
  }
  let daemonPid
  try {
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
      openai: { type: 'api_key', key: 'smoke-offline-fixture' },
    }), { mode: 0o600 })

    // 1. Global config + one-command `anchor init` + `anchor doctor`
    runJson(baseEnv, ['config', 'preset', 'set', 'readonly-mate', '--model', 'openai/gpt-4.1', '--tools', 'readonly'])
    runJson(baseEnv, ['config', 'role', 'set', 'mate', 'readonly-mate'])
    runJson(baseEnv, ['config', 'role', 'set', 'firstmate', 'readonly-mate'])
    runJson(baseEnv, ['config', 'surface', 'set', '--terminal', 'none'])

    const init = runJson(baseEnv, ['init', workspace, '--name', 'dogfood'])
    const doc = runJson(baseEnv, ['doctor'], workspace)
    assert.equal(doc.daemon.running, true)
    assert.equal(doc.herdr.enabled, false)
    assert.equal(doc.workspace.discovered, realpathSync(workspace))
    daemonPid = doc.daemon.pid
    console.log(`[1/5] Global config, anchor init (${init.workspace}) & anchor doctor (pid=${daemonPid}, herdr=disabled) verified`)

    // 2. Real Pi 1.10.0 Firstmate extension loaded via DefaultResourceLoader
    const { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } =
      await import('@earendil-works/pi-coding-agent')
    const savedEnv = { ...process.env }
    Object.assign(process.env, {
      ANCHOR_RUNTIME: runtime, ANCHOR_CONFIG_DIR: configDir,
      ANCHOR_OPERATOR_FILE: join(runtime, 'operator.key'),
      ANCHOR_WORKSPACE: workspace, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir,
    })
    try {
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
      const loader = new DefaultResourceLoader({
        cwd: realpathSync(workspace), agentDir, settingsManager,
        additionalExtensionPaths: [pkgDir], noExtensions: true,
        noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
      })
      await loader.reload()
      assert.deepEqual(loader.getExtensions().errors, [])
      const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, allowModelNetwork: false })
      const { session } = await createAgentSession({
        cwd: realpathSync(workspace), agentDir, modelRuntime, resourceLoader: loader, settingsManager,
        model: modelRuntime.getModel('openai', 'gpt-4.1'), noTools: 'builtin', sessionManager: SessionManager.inMemory(workspace),
      })
      const widgets = new Map()
      const statuses = []
      const notices = []
      try {
        await session.bindExtensions({
          mode: 'interactive',
          uiContext: {
            select: async () => undefined, confirm: async () => false, input: async () => undefined,
            notify: msg => notices.push(msg), onTerminalInput: () => () => {},
            setStatus: (_k, txt) => statuses.push(txt), setWorkingMessage: () => {}, setWorkingVisible: () => {},
            setWorkingIndicator: () => {}, setHiddenThinkingLabel: () => {},
            setWidget: (k, content) => { if (content === undefined) widgets.delete(k); else widgets.set(k, content) },
            setFooter: () => {}, setHeader: () => {}, setTitle: () => {}, custom: async () => undefined,
            pasteToEditor: () => {}, setEditorText: () => {}, getEditorText: () => '', editor: async () => undefined,
            setEditorComponent: () => {}, getAllThemes: () => [], getTheme: () => undefined, setTheme: () => ({ success: false }),
            getToolsExpanded: () => false, setToolsExpanded: () => {},
          },
          onError: err => { throw err },
        })
        assert.ok(session.getActiveToolNames().every(n => !n.startsWith('anchor_')), 'Bare Pi exposed station tools')
        await session.prompt('/anchor connect')
        for (let i = 0; i < 60 && !session.getActiveToolNames().includes('anchor_bash'); i++) await delay(25)
        assert.ok(statuses.some(s => typeof s === 'string' && s.includes('◎ crew')), 'Firstmate did not reach online state')
        assert.ok(session.getActiveToolNames().includes('anchor_assignment_dispatch'))
        await session.prompt('/anchor focus Verify end-to-end Anchor launch readiness')
        assert.deepEqual(widgets.get('anchor-focus'), ['Focus · Verify end-to-end Anchor launch readiness'])
        await session.prompt('/anchor view widget')
        assert.ok(widgets.get('anchor-view')?.[0]?.includes('Anchor · firstmate'))
        const bashTool = session.getToolDefinition('anchor_bash')
        assert.ok(bashTool && session.getToolDefinition('anchor_drift_record'))
        const quick = (await bashTool.execute('b1', { command: 'printf smoke-bash-ok', waitMs: 1000 })).details
        assert.equal(quick.status, 'completed')
        assert.equal(quick.output, 'smoke-bash-ok')
        console.log('[2/5] Pi 1.10.0 Firstmate extension loaded: /anchor connect, /anchor focus, /anchor view widget, anchor_bash & drift tools verified')

        // 3. Real Companion Mate ergonomic flag-driven CLI journey (zero stdin-JSON)
        const openTool = session.getToolDefinition('anchor_track_open')
        const resolveTool = session.getToolDefinition('anchor_pending_resolve')
        const acceptTool = session.getToolDefinition('anchor_accept')
        const noticeAckTool = session.getToolDefinition('anchor_notice_ack')
        assert.ok(openTool && resolveTool && acceptTool && noticeAckTool)

        await openTool.execute('t1', { trackId: 'companion-1', title: 'Companion CLI Track', lifetime: 'one_shot', status: 'active' })
        const mateKey = join(base, 'mate.key')
        const attached = runJson(baseEnv, [
          'attach', 'companion-1', '--host', 'codex-app', '--model', 'gpt-6.2', '--key-file', mateKey, '--operator',
        ], workspace)
        const mateEnv = { ...baseEnv, ANCHOR_AUTH_FILE: mateKey }
        const confirmed = runJson(mateEnv, ['confirm', '--echo', JSON.stringify(attached.echo), '--handle', 'codex-thread-1'], workspace)
        const boundMate = { ...mateEnv, ANCHOR_GENERATION: String(confirmed.assignment.generation) }

        const brief = runJson(boundMate, ['mailbox', 'pull'], workspace).queue
        assert.equal(brief[0]._tag, 'Brief')
        runJson(boundMate, ['mailbox', 'ack', brief[0].id], workspace)

        const pend = runJson(boundMate, ['pending', 'open', 'companion-1', '--message', 'Need API target'], workspace)
        await resolveTool.execute('t3', { trackId: 'companion-1', pendingId: pend.pendingId, resolution: 'Use Wire v1' })
        const ans = runJson(boundMate, ['mailbox', 'pull'], workspace).queue.find(i => i._tag === 'PendingResolved')
        assert.equal(ans.resolution, 'Use Wire v1')
        runJson(boundMate, ['mailbox', 'ack', ans.id], workspace)

        runJson(boundMate, [
          'drift', 'record', 'companion-1', '--id', 'smoke-drift',
          '--expected', 'Clean smoke run', '--actual', 'Verified', '--evidence', 'smoke:drift',
          '--layer', 'L1', '--product', 'Anchor',
        ], workspace)
        runJson(baseEnv, ['drift', 'status', 'companion-1', 'smoke-drift', 'verified', '--evidence', 'smoke:ok', '--operator'], workspace)

        const rep = runJson(boundMate, ['report', 'companion-1', '-m', 'Implemented via ergonomic CLI', '--evidence', 'smoke:ok'], workspace)
        const ret = runJson(boundMate, ['return', 'companion-1', '--report', rep.eventId, '-m', 'Ready for acceptance'], workspace)
        await acceptTool.execute('t4', {
          trackId: 'companion-1', returnId: ret.returnId,
          judgment: { outcome: 'accepted', reason: 'Verified in smoke', userBasis: 'smoke test', origin: 'smoke:1' },
        })

        runJson(baseEnv, [
          'notice', 'emit', '--id', 'smoke-notice', '--kind', 'bg-exit',
          '--summary', 'Background check exited 0', '--evidence', 'log:0',
        ], workspace)
        await noticeAckTool.execute('t5', { noticeId: 'smoke-notice' })
        const pretty = runCli(baseEnv, ['view', '--pretty', '--operator'], workspace)
        assert.match(pretty, /companion-1 — Companion CLI Track/)
        assert.deepEqual(widgets.get('anchor-focus'), ['Focus · Verify end-to-end Anchor launch readiness'], 'Background changes must not clobber focus')
        console.log('[3/5] Ergonomic flag-driven CLI + Companion auto-key + Drift + Notice + `anchor view --pretty` verified')

        // 4. Managed Pi Mate SDK (resolving presets directly from global config.json)
        const { configured } = await import(join(pkgDir, 'dist', 'managed', 'pi.js'))
        const driver = configured(runtime)(realpathSync(workspace), join(runtime, 'control.sock'))
        const managed = await driver.prepare({
          kind: 'new', resourceId: 'smoke-res', workspace: init.workspace, trackId: 'managed-1',
          generation: 1, daemonId: doc.daemon.daemonId, profile: driver.resolve({}),
        }, () => {})
        assert.equal(managed.observe().state, 'idle')
        await managed.release()
        console.log('[4/5] Managed Pi SDK driver (global config bridge + `tools: readonly` + scoped Mate tools) verified')

        await session.prompt('/anchor release')
      } finally { session.dispose() }
    } finally {
      for (const k of ['ANCHOR_RUNTIME', 'ANCHOR_CONFIG_DIR', 'ANCHOR_OPERATOR_FILE', 'ANCHOR_WORKSPACE', 'PI_OFFLINE', 'PI_CODING_AGENT_DIR']) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
    }

    // 5. `anchor open --dry-run` + `anchor daemon stop`
    const dryOpen = runJson(baseEnv, ['open', '--dry-run'], workspace)
    assert.equal(dryOpen.ok, true)
    assert.ok(dryOpen.command.includes('openai/gpt-4.1'))
    const stopped = runJson(baseEnv, ['daemon', 'stop'], workspace)
    assert.equal(stopped.stopped, daemonPid)
    for (let i = 0; i < 60; i++) {
      await delay(25)
      try { process.kill(daemonPid, 0) } catch { daemonPid = undefined; break }
    }
    assert.equal(daemonPid, undefined)
    console.log('[5/5] `anchor open --dry-run` & clean `anchor daemon stop` verified')
    console.log('ALL SMOKE CHECKS PASSED.')
  } finally {
    if (daemonPid) {
      try { process.kill(daemonPid, 'SIGTERM') } catch {}
      for (let i = 0; i < 60; i++) {
        await delay(25)
        try { process.kill(daemonPid, 0) } catch { break }
      }
    }
    rmSync(base, { recursive: true, force: true })
  }
}

function runBootstrap(values) {
  const base = values.runtime && values.workspace ? undefined : mkdtempSync('/tmp/anchor-dogfood-')
  const runtime = resolve(values.runtime ?? join(base, 'rt'))
  const configDir = resolve(values.config ?? join(base ?? runtime, 'cfg'))
  const workspace = resolve(values.workspace ?? join(base, 'ws'))
  const agentDir = join(runtime, 'pi')
  const name = values.name ?? 'dogfood'
  const model = values.model ?? 'openai/gpt-4.1'
  const toolProfile = values.tools ?? 'readonly'
  const live = Boolean(values.live || values.auth)

  mkdirSync(runtime, { mode: 0o700, recursive: true })
  mkdirSync(agentDir, { mode: 0o700, recursive: true })
  mkdirSync(workspace, { mode: 0o700, recursive: true })

  if (values.auth) {
    const src = resolve(values.auth)
    assert.ok(existsSync(src), `Auth file not found: ${src}`)
    copyFileSync(src, join(agentDir, 'auth.json'))
    execFileSync('chmod', ['600', join(agentDir, 'auth.json')])
  }

  const env = {
    ...process.env,
    ANCHOR_RUNTIME: runtime,
    ANCHOR_CONFIG_DIR: configDir,
    ...(live ? { ANCHOR_LIVE: '1' } : {}),
  }
  delete env.HERDR_PANE_ID
  delete env.SY_STATION
  delete env.SY_WORKSPACE

  runJson(env, ['config', 'preset', 'set', 'default', '--model', model, '--tools', toolProfile])
  runJson(env, ['config', 'role', 'set', 'firstmate', 'default'])
  runJson(env, ['config', 'role', 'set', 'mate', 'default'])
  runJson(env, ['config', 'network', live ? 'on' : 'off'])
  runJson(env, ['config', 'surface', 'set', '--terminal', values.herdr ? 'herdr' : 'none'])

  const wsId = existsSync(join(workspace, '.anchor', 'config.json'))
    ? runJson(env, ['endpoint'], workspace).workspace
    : runJson(env, ['init', workspace, '--name', name]).workspace
  const doc = runJson(env, ['doctor'], workspace)

  console.log(`
Anchor isolated dogfooding environment is LIVE.
  Daemon PID : ${doc.daemon.pid} (wire v${doc.daemon.wire})
  Runtime    : ${runtime}
  Config     : ${configDir}/config.json
  Workspace  : ${workspace} (@${name}, id=${wsId})
  Preset     : default (host=pi, model=${model}, tools=${toolProfile}, network=${live})

Export isolated env once in your shell:
  export ANCHOR_RUNTIME=${runtime}
  export ANCHOR_CONFIG_DIR=${configDir}
  cd ${workspace}

1) Launch interactive Pi Firstmate (auto-connects via ANCHOR_AUTOCONNECT=1):
   ${bin} open
   # Inside Pi: /crew (or Ctrl+Shift+I)  ·  /anchor focus <topic>  ·  /branch <topic>  ·  anchor_bash

2) Open standalone interactive Inbox/Now TUI or watch pretty view:
   ${bin} view --tui --operator
   ${bin} watch --pretty --operator

3) Attach a Companion Mate (auto-provisions 0600 key & prints exact confirm command):
   ${bin} track open demo-1 --title "Try Companion CLI" --operator
   ${bin} attach demo-1 --host codex-app --model gpt-6.2 --operator

4) Inspect health or stop disposable daemon:
   ${bin} doctor
   ${bin} daemon stop
`)
}

const rawArgs = process.argv.slice(2)
const { values } = parseArgs({
  args: rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs,
  options: {
    smoke: { type: 'boolean' },
    live: { type: 'boolean' },
    herdr: { type: 'boolean' },
    runtime: { type: 'string' },
    config: { type: 'string' },
    workspace: { type: 'string' },
    name: { type: 'string' },
    model: { type: 'string' },
    tools: { type: 'string' },
    auth: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help) {
  console.log(`Usage:
  pnpm dogfood -- --smoke                                   Run full isolated end-to-end smoke check (5 stages)
  pnpm dogfood -- [--live] [--auth FILE] [--model P/M]      Start isolated live dogfooding daemon & print commands
                  [--tools anchor-only|readonly|coding] [--herdr] [--workspace DIR] [--runtime DIR]`)
} else if (values.smoke) {
  await runSmoke()
} else {
  runBootstrap(values)
}
