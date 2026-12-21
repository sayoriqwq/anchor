import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/anchor', import.meta.url))

function run(env, args, cwd) {
  return execFileSync(bin, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 15_000,
  })
}
function runJson(env, args, cwd) {
  const out = run(env, [...args, '--json'], cwd)
  return JSON.parse(out)
}

test('dogfood smoke ignores inherited mock Mate, provider, Pi and terminal environment before importing Pi', () => {
  const home = mkdtempSync(join(tmpdir(), 'fake-mate-'))
  const missing = join(home, 'must-not-touch')
  try {
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/dogfood.mjs', import.meta.url)), '--smoke'], {
      env: { HOME: home, TMPDIR: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, PI_OFFLINE: '1',
        ANCHOR_ROLE: 'mate', ANCHOR_AUTOCONNECT: '1', ANCHOR_AUTH_FILE: missing, ANCHOR_WORLD: 'mock', ANCHOR_RUNTIME: missing,
        ANCHOR_GENERATION: '8', ANCHOR_RESOURCE: 'dummy', ANCHOR_TRACK: 'dummy', HERDR_PANE_ID: 'dummy', HERDR_SOCKET_PATH: missing,
        SY_WORKSPACE: missing, SY_STATION: 'dummy', OPENAI_API_KEY: 'not-a-real-key', PI_CODING_AGENT_DIR: missing },
      encoding: 'utf8', timeout: 30_000,
    })
    assert.match(out, /ALL SMOKE CHECKS PASSED/)
    assert.ok(!existsSync(missing))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('ergonomic flag-driven CLI: zero stdin-JSON, cwd auto-discovery, companion key provisioning, drift, notice and doctor', async () => {
  const base = mkdtempSync(join(tmpdir(), 'cli-ergo-'))
  const runtime = join(base, 'rt')
  const configDir = join(base, 'cfg')
  const ws = join(base, 'project')
  const nested = join(ws, 'src', 'feature')
  mkdirSync(nested, { recursive: true })

  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: base,
    TMPDIR: base,
    ANCHOR_RUNTIME: runtime,
    ANCHOR_CONFIG_DIR: configDir,
    PI_OFFLINE: '1',
  }
  let daemonPid
  try {
    // 1. Configure global presets, roles, and explicit zero-Herdr surface via CLI
    const p = runJson(env, ['config', 'preset', 'set', 'fm-default', '--model', 'deepseek/deepseek-chat', '--thinking', 'medium', '--tools', 'coding'], base)
    assert.equal(p.preset, 'fm-default')
    runJson(env, ['config', 'role', 'set', 'firstmate', 'fm-default'], base)
    runJson(env, ['config', 'surface', 'set', '--terminal', 'none'], base)
    const cfg = runJson(env, ['config', 'show'], base)
    assert.equal(cfg.config.roles.firstmate, 'fm-default')
    assert.equal(cfg.config.surface.terminal, 'none')

    // 2. Initialize workspace in one ergonomic command (auto-starts daemon, registers @demo)
    const init = runJson(env, ['init', ws, '--name', 'demo'], base)
    assert.equal(init.state, 'committed')
    assert.ok(init.result.workspace)

    // 3. `anchor doctor` from nested directory discovers workspace & verifies Herdr disabled
    const doc = runJson(env, ['doctor'], nested)
    assert.equal(doc.daemon.running, true)
    daemonPid = doc.daemon.pid
    assert.equal(doc.herdr.enabled, false)
    assert.equal(doc.workspace.discovered, realpathSync(ws))

    // 4. Open Track + attach companion with auto-provisioned key file, NO -w flag (cwd discovery!) and NO stdin-JSON!
    const opened = runJson(env, ['track', 'open', 'feat-1', '--title', 'Flag Ergonomics', '--operator'], nested)
    assert.equal(opened.state, 'committed')

    const keyFile = join(base, 'mate-feat-1.key')
    const attached = runJson(env, [
      'attach', 'feat-1', '--host', 'codex-app', '--model', 'gpt-6.2', '--key-file', keyFile, '--operator',
    ], nested)
    assert.equal(attached.state, 'committed')
    assert.ok(existsSync(keyFile), 'attach must auto-provision 0600 companion key file')

    // 5. Companion confirms, pulls Brief, acks, opens decision Pending, reports, records Drift, returns
    const mateEnv = { ...env, ANCHOR_AUTH_FILE: keyFile }
    const confirmed = runJson(mateEnv, ['confirm', '--echo', JSON.stringify(attached.result.echo), '--handle', 'codex-thread-9'], nested)
    assert.equal(confirmed.state, 'committed')
    const boundMate = { ...mateEnv, ANCHOR_GENERATION: String(confirmed.result.assignment.generation) }

    const mail = runJson(boundMate, ['mailbox', 'pull'], nested)
    assert.equal(mail.result.queue[0]._tag, 'Brief')
    const acked = runJson(boundMate, ['mailbox', 'ack', mail.result.queue[0].id], nested)
    assert.equal(acked.state, 'committed')

    const pend = runJson(boundMate, [
      'pending', 'open', 'feat-1', '--kind', 'decision',
      '--message', 'Ship flag-driven CLI?', '--basis', '31 tests green',
      '--option', 'Ship now::low risk', '--option', 'Defer::delays launch',
    ], nested)
    assert.equal(pend.state, 'committed')

    const resolved = runJson(env, [
      'pending', 'resolve', 'feat-1', pend.result.pendingId, '--resolution', 'Ship now', '--operator',
    ], nested)
    assert.equal(resolved.state, 'committed')

    // Companion pulls and ACKs the PendingResolved answer before returning
    const ansMail = runJson(boundMate, ['mailbox', 'pull'], nested)
    const ansItem = ansMail.result.queue.find(i => i._tag === 'PendingResolved')
    assert.equal(ansItem.resolution, 'Ship now')
    assert.equal(runJson(boundMate, ['mailbox', 'ack', ansItem.id], nested).state, 'committed')

    const drifted = runJson(boundMate, [
      'drift', 'record', 'feat-1', '--id', 'd-cli',
      '--expected', 'Users pass stdin JSON', '--actual', 'Users prefer flags',
      '--evidence', 'dec:771', '--layer', 'L1', '--product', 'Anchor',
    ], nested)
    assert.equal(drifted.state, 'committed')
    const driftUpd = runJson(env, [
      'drift', 'status', 'feat-1', 'd-cli', 'retired', '--evidence', 'cli:v1', '--operator',
    ], nested)
    assert.equal(driftUpd.result.status, 'retired')
    const driftList = runJson(env, ['drift', 'list', 'feat-1', '--operator'], nested)
    assert.equal(driftList.result.length, 1)

    for (const [path, pattern] of [['report', /--coverage/], ['return', /--target/], ['mailbox ack', /itemId/]])
      assert.match(run(env, [...path.split(' '), '--help'], nested), pattern)
    const prefs = runJson(env, ['workspace', 'set', '--returns', 'firstmate', '--nudge', 'urgent-only', '--operator'], nested)
    assert.deepEqual(prefs.result, { nudge: 'urgent-only', returns: 'firstmate' })
    assert.deepEqual(runJson(env, ['workspace', 'get', '--operator'], nested).result, prefs.result)
    runJson(env, ['workspace', 'set', '--returns', 'user', '--operator'], nested)
    const coverage = [{ scope: 'Outside', done: false, subject: '部署需另批' }]
    const rep = runJson(boundMate, ['report', 'feat-1', '-m', 'Implemented flag CLI', '--evidence', 'test:pass', '--coverage', JSON.stringify(coverage)], nested)
    assert.equal(rep.state, 'committed')
    const ret = runJson(boundMate, ['return', 'feat-1', '--report', rep.result.eventId, '-m', 'Ready for acceptance'], nested)
    assert.equal(ret.state, 'committed')
    assert.equal(ret.result.target, 'user')
    runJson(boundMate, ['report', 'feat-1', '-m', 'Later update', '--evidence', 'later'], nested)
    assert.deepEqual(runJson(env, ['view', '--operator'], nested).result.inbox[0].coverage, coverage)
    assert.match(run(env, ['view', '--pretty', '--operator'], nested), /Outside · open · 部署需另批/)

    const acc = runJson(env, [
      'accept', 'feat-1', ret.result.returnId,
      '--outcome', 'accepted', '--reason', 'Clean flag ergonomics',
      '--user-basis', 'user approved', '--origin', 'cli:test', '--operator',
    ], nested)
    assert.equal(acc.state, 'committed')

    // 6. Unprivileged Notice auto-resolves workspace UUID from .anchor/config.json, then ack + pretty view
    const notice = runJson(env, [
      'notice', 'emit', '--id', 'bg-check-1', '--kind', 'background-exit',
      '--summary', 'Test suite green', '--evidence', 'log:test',
    ], nested)
    assert.equal(notice.state, 'committed')
    const nAck = runJson(env, ['notice', 'ack', 'bg-check-1', '--operator'], nested)
    assert.equal(nAck.state, 'committed')

    const pretty = run(env, ['view', '--pretty', '--operator'], nested)
    assert.match(pretty, /feat-1 — Flag Ergonomics/)

    // 7. `anchor open --dry-run` builds Firstmate launch command with preset model & thinking
    const dryOpen = runJson(env, ['open', '--dry-run'], nested)
    assert.equal(dryOpen.ok, true)
    assert.ok(dryOpen.command.includes('deepseek/deepseek-chat'))
    assert.ok(dryOpen.command.includes('medium'))

    // 8. `anchor daemon stop` cleanly shuts down our isolated daemon
    const stopped = runJson(env, ['daemon', 'stop'], nested)
    assert.equal(stopped.result.stopped, daemonPid)
    for (let i = 0; i < 60; i++) {
      await delay(25)
      try { process.kill(daemonPid, 0) } catch { daemonPid = undefined; break }
    }
    assert.equal(daemonPid, undefined, 'daemon did not exit after `anchor daemon stop`')
  } finally {
    if (daemonPid) {
      try { process.kill(daemonPid, 'SIGTERM') } catch {}
    }
    rmSync(base, { recursive: true, force: true })
  }
})
