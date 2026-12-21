import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/anchor', import.meta.url))
export const trackId = 'sample'
export const question = { kind: 'blocked', target: 'firstmate', message: 'Which source?' }
export const report = { message: 'Compiled', evidence: 'build.log', next: 'Review' }
export const judgment = { outcome: 'rejected', userBasis: 'user requires evidence', origin: 'review:1', reason: 'missing trace' }
export const decision = { decisionId: 'scope', weight: 'heavy', inferred: false, message: 'Include trace', basis: 'evidence', origin: 'review:1' }
export const approval = { approvalId: 'grant', action: 'inspect log', work: 'trace', conditions: 'read-only', validity: 'today', userQuote: 'Read log', origin: 'review:2' }
export function ok(reply) {
  assert.ok(['committed', 'read'].includes(reply.state), JSON.stringify(reply))
  return reply.result
}
export function denied(reply, code) {
  assert.equal(reply.state, 'rejected', JSON.stringify(reply))
  if (code) assert.equal(reply.code, code, JSON.stringify(reply))
}
const reads = new Set(['view', 'history', 'operation.get', 'identity', 'endpoint', 'mailbox.pull', 'decision.list', 'approval.list', 'drift.list', 'retire.preview', 'mailbox.review'])
export function rig(t) {
  assert.equal(process.env.HOME, tmpdir(), 'run using pnpm test in an isolated environment')
  assert.equal(Object.keys(process.env).some(k => /^(SY_|HERDR_|ANCHOR_)/.test(k)), false)
  const base = mkdtempSync(join(tmpdir(), 'run-'))
  const runtime = join(base, 'r')
  const root = join(base, 'w')
  mkdirSync(root)
  const socketPath = join(runtime, 'control.sock')
  const operator = { file: join(runtime, 'operator.key') }
  let owned
  async function cli(actor, verb, fields = {}, { workspace = root, op, runtime: dir = runtime } = {}) {
    const args = ['-w', workspace, ...(op ? ['--op', op] : []), ...verb.split('.')]
    const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: base, TMPDIR: base, ANCHOR_RUNTIME: dir,
      ...(actor?.file && { ANCHOR_AUTH_FILE: actor.file }), ...(actor?.generation && { ANCHOR_GENERATION: String(actor.generation) }) }
    return new Promise((resolve, reject) => {
      const p = execFile(bin, args, { cwd: base, env, timeout: 12000 }, (err, out, stderr) => {
        try {
          const value = JSON.parse(out)
          assert.equal(err?.code ?? 0, ['read', 'committed'].includes(value.state) ? (value.result?.status === 'blocked' ? 2 : 0) : 1)
          resolve(value)
        } catch (error) { reject(new Error(`${verb}: ${error}; ${out}; ${stderr}`)) }
      })
      p.stdin.on('error', () => {})
      p.stdin.end(JSON.stringify(fields))
    })
  }
  function http(actor, path, data, extra = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, agent: false, path, method: data ? 'POST' : 'GET', headers: {
        'content-type': 'application/json', ...(actor?.file && { authorization: `Bearer ${readFileSync(actor.file, 'utf8')}` }),
        ...(actor?.generation && { 'x-anchor-generation': String(actor.generation) }), ...extra,
      } }, resolve)
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('test request timeout')))
      req.end(data && JSON.stringify(data))
    })
  }
  async function raw(actor, data, url = '/v1/call') {
    const res = await http(actor, url, data)
    let text = ''
    for await (const chunk of res) text += chunk
    return JSON.parse(text)
  }
  function wire(actor, verb, fields = {}, { workspace = root, op } = {}) {
    return raw(actor, { workspace, command: { verb, ...fields }, ...(!reads.has(verb) && { opId: op ?? randomUUID() }) })
  }
  async function start() {
    const result = ok(await cli(null, 'daemon.start'))
    owned = result
    return result
  }
  async function stop(signal = 'SIGTERM') {
    if (!owned) return
    const status = ok(await raw(null, undefined, '/v1/status'))
    assert.equal(status.daemonId, owned.daemonId)
    assert.equal(status.pid, owned.pid)
    process.kill(status.pid, signal)
    owned = undefined
    for (let i = 0; i < 100; i++) {
      await delay(20)
      if (!existsSync(socketPath)) return
      try { process.kill(status.pid, 0) } catch { return }
    }
    throw new Error('test daemon still live')
  }
  t.after(async () => { await stop(); rmSync(base, { recursive: true, force: true }) })
  function key() {
    const file = join(base, randomUUID())
    const secret = randomBytes(32).toString('hex')
    writeFileSync(file, secret, { mode: 0o600 })
    return { file, claim: createHash('sha256').update(secret).digest('hex') }
  }
  async function lease(takeover, workspace = root) {
    const k = key()
    const result = ok(await wire(operator, 'lease.acquire', { holder: 'one', session: 'local-session', host: 'test', claim: k.claim, takeover }, { workspace }))
    return { ...k, ...result }
  }
  async function attach(rootActor, generation = 0, id = trackId, workspace = root) {
    const k = key()
    const result = ok(await wire(rootActor, generation ? 'assignment.handover' : 'assignment.attach', {
      trackId: id, host: 'sealed', model: 'tiny', preset: 'fixture', expectedGeneration: generation, claim: k.claim,
      ...(generation && { takeoverBasis: 'explicitly checked' }),
    }, { workspace }))
    const confirmed = ok(await wire(k, 'assignment.confirm', { echo: result.echo, resumeHandle: `handle-${generation}` }, { workspace }))
    return { ...k, generation: confirmed.assignment.generation }
  }
  async function setup(config = {}) {
    await start()
    const w = ok(await wire(operator, 'workspace.init', { name: 'alpha', ...config }))
    const fm = await lease()
    ok(await wire(fm, 'track.open', { trackId, title: 'Sample', status: 'active', lifetime: 'one_shot' }))
    const mate = await attach(fm)
    return { w, fm, mate }
  }
  return { runtime, base, root, operator, socketPath, setup, start, stop, cli, http, raw, wire, lease, attach, key }
}
