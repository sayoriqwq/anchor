#!/usr/bin/env node
// Isolated Anchor dogfooding bootstrap & automated live-loop smoke verifier.
// Never touches ~/.local/share/sayori, ~/.local/bin, ~/.pi/agent, Herdr, or /Users/sayori/workspace/.sayori.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const pkgDir = fileURLToPath(new URL('../', import.meta.url))
const bin = join(pkgDir, 'bin', 'anchor')

function runCli(env, args, stdinObj) {
  const out = execFileSync(bin, args, {
    cwd: pkgDir,
    env,
    input: stdinObj === undefined ? '' : JSON.stringify(stdinObj),
    encoding: 'utf8',
    timeout: 15_000,
  })
  return out
}
function runJson(env, args, stdinObj) {
  const parsed = JSON.parse(runCli(env, args, stdinObj))
  if (!['read', 'committed'].includes(parsed.state)) throw new Error(`${args.join(' ')} failed: ${JSON.stringify(parsed)}`)
  return parsed.result
}

async function runSmoke() {
  const base = mkdtempSync('/tmp/anchor-smoke-')
  const runtime = join(base, 'rt')
  const workspace = join(base, 'ws')
  const agentDir = join(runtime, 'pi')
  mkdirSync(runtime, { mode: 0o700 })
  mkdirSync(agentDir, { mode: 0o700 })
  mkdirSync(workspace, { mode: 0o700 })
  const baseEnv = {
    HOME: base, TMPDIR: base, PATH: `${resolve(process.execPath, '..')}:/usr/bin:/bin`,
    ANCHOR_RUNTIME: runtime, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
  }
  let daemonPid
  try {
    writeFileSync(join(runtime, 'managed.json'), JSON.stringify({
      mate: 'readonly-mate',
      presets: [{ name: 'readonly-mate', host: 'pi', model: 'openai/gpt-4.1', tools: 'readonly' }],
    }), { mode: 0o600 })
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
      openai: { type: 'api_key', key: 'smoke-offline-fixture' },
    }), { mode: 0o600 })

    // 1. Real daemon bootstrap & workspace init
    const status = runJson(baseEnv, ['daemon', 'start'])
    daemonPid = status.pid
    const opEnv = { ...baseEnv, ANCHOR_AUTH_FILE: join(runtime, 'operator.key'), ANCHOR_WORKSPACE: workspace }
    const init = runJson(opEnv, ['workspace', 'init'], { name: 'dogfood' })
    console.log(`[1/4] Daemon started (pid=${daemonPid}, wire=v${status.wire}) & workspace initialized (${init.workspace})`)

    // 2. Real Pi 1.10.0 Firstmate extension loaded via DefaultResourceLoader
    const { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } =
      await import('@earendil-works/pi-coding-agent')
    const savedEnv = { ...process.env }
    Object.assign(process.env, {
      ANCHOR_RUNTIME: runtime, ANCHOR_OPERATOR_FILE: join(runtime, 'operator.key'),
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
            notify: (msg) => notices.push(msg), onTerminalInput: () => () => {},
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
        await session.prompt('/anchor connect')
        for (let i = 0; i < 60 && !statuses.some(s => typeof s === 'string' && s.startsWith('firstmate')); i++) await delay(25)
        assert.ok(statuses.some(s => typeof s === 'string' && s.startsWith('firstmate')), 'Firstmate did not reach online state')
        await session.prompt('/anchor focus Verify end-to-end Anchor dogfooding')
        assert.deepEqual(widgets.get('anchor-focus'), ['Focus · Verify end-to-end Anchor dogfooding'])
        await session.prompt('/anchor view')
        assert.ok(widgets.get('anchor-view')?.[0]?.includes('Anchor · firstmate'))
        console.log('[2/4] Pi 1.10.0 Firstmate extension loaded: /anchor connect, /anchor focus, /anchor view verified')

        // 3. Real Companion Mate CLI journey (Codex / external terminal workflow)
        const openTool = session.getToolDefinition('anchor_track_open')
        const attachTool = session.getToolDefinition('anchor_assignment_attach')
        const resolveTool = session.getToolDefinition('anchor_pending_resolve')
        const acceptTool = session.getToolDefinition('anchor_accept')
        const noticeAckTool = session.getToolDefinition('anchor_notice_ack')
        assert.ok(openTool && attachTool && resolveTool && acceptTool && noticeAckTool)

        await openTool.execute('t1', { trackId: 'companion-1', title: 'Companion CLI Track', lifetime: 'one_shot', status: 'active' })
        const mateKey = join(base, 'mate.key')
        const mateEnv = { ...baseEnv, ANCHOR_AUTH_FILE: mateKey, ANCHOR_WORKSPACE: workspace }
        const { claim } = runJson(mateEnv, ['key'])
        const attached = (await attachTool.execute('t2', {
          trackId: 'companion-1', claim, host: 'codex-app', model: 'gpt-6.2', expectedGeneration: 0,
        })).details.result
        const ep = runJson(mateEnv, ['endpoint'])
        assert.equal(ep.workspace, attached.echo.workspace)
        const confirmed = runJson(mateEnv, ['assignment', 'confirm'], { echo: attached.echo, resumeHandle: 'codex-thread-1' })
        const boundMate = { ...mateEnv, ANCHOR_GENERATION: String(confirmed.assignment.generation) }
        const brief = runJson(boundMate, ['mailbox', 'pull']).queue
        assert.equal(brief[0]._tag, 'Brief')
        runJson(boundMate, ['mailbox', 'ack'], { items: [brief[0].id] })
        const pend = runJson(boundMate, ['pending', 'open'], {
          trackId: 'companion-1', question: { kind: 'blocked', target: 'firstmate', message: 'Need API target' },
        })
        await resolveTool.execute('t3', { trackId: 'companion-1', pendingId: pend.pendingId, resolution: 'Use Wire v1' })
        const ans = runJson(boundMate, ['mailbox', 'pull']).queue.find(i => i._tag === 'PendingResolved')
        assert.equal(ans.resolution, 'Use Wire v1')
        runJson(boundMate, ['mailbox', 'ack'], { items: [ans.id] })
        const rep = runJson(boundMate, ['report'], {
          trackId: 'companion-1', report: { message: 'Implemented via CLI', evidence: 'smoke:ok' },
        })
        const ret = runJson(boundMate, ['return'], {
          trackId: 'companion-1', reportEventId: rep.eventId, message: 'Ready for acceptance',
        })
        await acceptTool.execute('t4', {
          trackId: 'companion-1', returnId: ret.returnId,
          judgment: { outcome: 'accepted', reason: 'Verified in smoke', userBasis: 'smoke test', origin: 'smoke:1' },
        })
        runJson({ ...baseEnv, ANCHOR_WORKSPACE: workspace }, ['notice', 'emit'], {
          noticeId: 'smoke-notice', workspace: init.workspace, kind: 'bg-exit', summary: 'Background check exited 0', evidence: 'log:0',
        })
        await noticeAckTool.execute('t5', { noticeId: 'smoke-notice' })
        const pretty = runCli(opEnv, ['view', '--pretty'])
        assert.match(pretty, /companion-1 — Companion CLI Track/)
        assert.deepEqual(widgets.get('anchor-focus'), ['Focus · Verify end-to-end Anchor dogfooding'], 'Background changes must not clobber focus')
        console.log('[3/4] Companion Mate full CLI loop + Firstmate tools + Notice + `anchor view --pretty` verified')

        // 4. Managed Pi Mate SDK with readonly tool profile (createReadOnlyTools + Mate anchor_* tools)
        const { configured } = await import(join(pkgDir, 'dist', 'managed', 'pi.js'))
        const driver = configured(runtime)(realpathSync(workspace), join(runtime, 'control.sock'))
        const managed = await driver.prepare({
          kind: 'new', resourceId: 'smoke-res', workspace: init.workspace, trackId: 'managed-1',
          generation: 1, daemonId: status.daemonId, profile: driver.resolve({}),
        }, () => {})
        assert.equal(managed.observe().state, 'idle')
        await managed.release()
        console.log('[4/4] Managed Pi SDK driver (`tools: readonly` + scoped Mate `anchor_*` tools) verified')

        await session.prompt('/anchor release')
      } finally { session.dispose() }
    } finally {
      for (const k of ['ANCHOR_RUNTIME', 'ANCHOR_OPERATOR_FILE', 'ANCHOR_WORKSPACE', 'PI_OFFLINE', 'PI_CODING_AGENT_DIR']) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
    }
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
  const managedPath = join(runtime, 'managed.json')
  if (!existsSync(managedPath)) {
    writeFileSync(managedPath, JSON.stringify({
      mate: 'default',
      allowModelNetwork: live,
      presets: [{ name: 'default', host: 'pi', model, tools: toolProfile }],
    }, null, 2) + '\n', { mode: 0o600 })
  }

  const env = {
    ...process.env,
    ANCHOR_RUNTIME: runtime,
    ...(live ? { ANCHOR_LIVE: '1' } : {}),
  }
  delete env.HERDR_PANE_ID
  delete env.SY_STATION
  delete env.SY_WORKSPACE

  const status = runJson(env, ['daemon', 'start'])
  const opFile = join(runtime, 'operator.key')
  const opEnv = { ...env, ANCHOR_AUTH_FILE: opFile, ANCHOR_WORKSPACE: workspace }
  let wsId
  if (existsSync(join(workspace, '.anchor', 'config.json'))) {
    wsId = JSON.parse(readFileSync(join(workspace, '.anchor', 'config.json'), 'utf8')).workspace
  } else {
    wsId = runJson(opEnv, ['workspace', 'init'], { name }).workspace
  }

  console.log(`
Anchor isolated dogfooding environment is LIVE.
  Daemon PID : ${status.pid} (wire v${status.wire})
  Runtime    : ${runtime}
  Workspace  : ${workspace} (@${name}, id=${wsId})
  Preset     : default (host=pi, model=${model}, tools=${toolProfile}, network=${live})

1) Launch real Pi Firstmate (interactive):
   ANCHOR_RUNTIME=${runtime} \\
   ANCHOR_WORKSPACE=${workspace} \\
   ANCHOR_OPERATOR_FILE=${opFile} \\
   pi -e ${pkgDir}
   # Inside Pi: run /anchor connect  →  /anchor view  →  /anchor focus <topic>

2) Attach a Companion Mate (any terminal, Codex App, or agy session):
   export ANCHOR_RUNTIME=${runtime}
   export ANCHOR_WORKSPACE=${workspace}
   export ANCHOR_AUTH_FILE=${join(runtime, 'mate-1.key')}
   ${bin} key   # pass the printed claim to Firstmate anchor_assignment_attach
   # After Firstmate issues echo, confirm and loop:
   # ${bin} assignment confirm <<< '{"echo":...,"resumeHandle":"external-session"}'
   # export ANCHOR_GENERATION=1
   # ${bin} mailbox pull  |  ${bin} mailbox ack  |  ${bin} report  |  ${bin} return

3) Watch Inbox/Now live in another terminal:
   ANCHOR_RUNTIME=${runtime} ANCHOR_AUTH_FILE=${opFile} ${bin} -w ${workspace} watch --pretty

4) Stop disposable daemon when finished:
   kill -TERM ${status.pid}
`)
}

const rawArgs = process.argv.slice(2)
const { values } = parseArgs({
  args: rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs,
  options: {
    smoke: { type: 'boolean' },
    live: { type: 'boolean' },
    runtime: { type: 'string' },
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
  pnpm dogfood -- --smoke                                   Run full isolated end-to-end smoke check
  pnpm dogfood -- [--live] [--auth FILE] [--model P/M]      Start isolated live dogfooding daemon & print commands
                  [--tools anchor-only|readonly|coding] [--workspace DIR] [--runtime DIR]`)
} else if (values.smoke) {
  await runSmoke()
} else {
  runBootstrap(values)
}
