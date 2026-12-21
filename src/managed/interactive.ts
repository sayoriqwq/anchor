// StationTransport.Managed. Named Herdr agents are terminal resources, never AGY conversation identities.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { assertPrivateDir, assertPrivateFile, digest, readSecretFile } from '../client/wire.js'
import type { Launch, Observation, Session, Unreleased } from '../core/transport.js'
import { decode, Fault, Id, requireThat as check } from '../wire/schema.js'
import { piPackagePath, type PresetConfig } from '../surface/config.js'
import { herdrAgentName, type HerdrSurface, type Tab } from '../surface/herdr.js'

const conversation = decode(Id)
function keyPath(runtime: string, resource: string) {
  const dir = assertPrivateDir(join(runtime, 'keys'), 'UNSAFE_DIRECTORY', true)
  return join(dir, `mate-${decode(Id)(resource)}.key`)
}
async function waitForFile(file: string, description: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      assertPrivateFile(file, 'INVALID_SESSION')
      return readFileSync(file, 'utf8')
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  check(false, 'NOT_READY', description)
}
function dropKey(file: string, claim: string) {
  if (!existsSync(file)) return
  check(digest(readSecretFile(file)) === claim, 'UNOWNED_HANDLE')
  for (const path of [`${file}.online`, `${file}.ready`]) if (existsSync(path)) unlinkSync(path)
  unlinkSync(file)
}
export async function reconcileTerminal(runtime: string, surface: HerdrSurface, session: string, saved: string, resourceId: string) {
  const { tab, owner, resource, endpoint } = JSON.parse(saved)
  check(surface.enabled && endpoint === session && resource === resourceId && tab?.name === herdrAgentName(resource),
    'PRESENCE_UNKNOWN', `Restore the original Herdr session (${endpoint || 'default'}) and inspect ${tab?.tabId} / ${tab?.name} before cleanup`)
  check(await surface.inspect(tab).catch(() => 'unknown') === 'missing', 'PRESENCE_UNKNOWN',
    `Previous terminal ${tab.tabId} / ${tab.name} may still be live. Inspect it before recovery; cleanup requires verified absence.`)
  dropKey(keyPath(runtime, resource), owner)
}
function piFile(cwd: string, intent: Launch) {
  const root = assertPrivateDir(join(cwd, '.anchor', 'sessions'), 'UNSAFE_SESSION_DIRECTORY', true)
  const dir = assertPrivateDir(join(root, 'interactive'), 'UNSAFE_SESSION_DIRECTORY', true)
  const file = intent.kind === 'new' ? join(dir, `${intent.resourceId}.jsonl`) : intent.resumeHandle
  if (intent.kind === 'resume') {
    check(isAbsolute(file) && dirname(file) === dir && basename(file).endsWith('.jsonl') && existsSync(file), 'NO_SESSION_REFERENCE')
    const stat = assertPrivateFile(file, 'INVALID_SESSION')
    check(stat.nlink === 1 && stat.size > 0, 'INVALID_SESSION')
    const header = JSON.parse(readFileSync(file, 'utf8').split('\n', 1)[0]!)
    check(header.type === 'session' && header.cwd === cwd && header.version === 3 && basename(file) === `${header.id}.jsonl`, 'SESSION_MISMATCH')
  } else {
    writeFileSync(file, JSON.stringify({ type: 'session', id: intent.resourceId, timestamp: new Date().toISOString(), cwd, version: 3 }) + '\n',
      { mode: 0o600, flag: 'wx' })
  }
  return file
}
export async function prepareTerminal(runtime: string, cwd: string, surface: HerdrSurface, endpoint: string,
  preset: PresetConfig, intent: Launch, policy: () => 'enabled' | 'inspect-only' | 'disabled', retain: (r: Unreleased) => void): Promise<Session> {
  const { profile, resourceId: resource, generation, trackId } = intent
  const { host, model, thinking, effort } = profile
  check(surface.enabled, 'MANAGED_UNAVAILABLE', 'Interactive management requires opt-in Herdr; use attach + target confirm for manual relay.')
  check(host === 'pi' || host === 'agy', 'HOST_MISMATCH')
  check(!intent.conversation || host === 'agy', 'HOST_MISMATCH')
  const saved = intent.kind === 'resume' ? intent.resumeHandle : undefined
  if (host === 'agy' && saved) check(saved.startsWith('agy:'), 'NO_SESSION_REFERENCE', 'AGY conversation was never registered; use explicit handover.')
  const id = host === 'agy' && saved ? conversation(saved.slice(4)) : intent.conversation
  const key = keyPath(runtime, resource)
  const secret = randomBytes(32).toString('hex')
  const claim = digest(secret)
  const proof = `${key}.ready`
  const command = [host]
  const env: Record<string, string> = { ANCHOR_RUNTIME: runtime, ANCHOR_WORLD: intent.workspace, ANCHOR_WORKSPACE: cwd,
    ANCHOR_TRACK: trackId, ANCHOR_GENERATION: String(generation), ANCHOR_AUTH_FILE: key, ANCHOR_ROLE: 'mate',
    ANCHOR_RESOURCE: resource, ANCHOR_AUTOCONNECT: '1', ANCHOR_OPERATOR_FILE: '', ANCHOR_TAKEOVER: '',
    ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }) }
  let tab: Tab | undefined
  let file: string | undefined
  const handle = () => file ?? (id ? `agy:${id}` : `unregistered:${resource}`)
  const descriptor = (tab: Tab) => JSON.stringify({ tab, resource, owner: claim, endpoint })
  writeFileSync(key, secret, { mode: 0o600, flag: 'wx', flush: true })
  try {
    if (host === 'pi') {
      const pkg = piPackagePath(preset.piAgentDir)
      file = piFile(cwd, intent)
      command.push('-e', pkg, '--session', file, '--model', model)
      if (thinking) command.push('--thinking', thinking)
      if (preset.piAgentDir) env.PI_CODING_AGENT_DIR = preset.piAgentDir
      env.ANCHOR_SESSION_FILE = file
    } else {
      command.push('--model', model)
      if (effort) command.push('--effort', effort)
      if (id) command.push('--conversation', id)
    }
    const opened = await surface.openTab({ workspaceLabel: trackId, tabLabel: `mate:${trackId} [${host}]`, display: `${trackId} / mate`,
      resource, cwd, command, env, focus: false })
    if (!opened.ok && opened.residual) {
      retain({ terminal: descriptor(opened.residual), resumeHandle: handle(), reason: opened.reason, ...(opened.blocked && { blocked: true }) })
      check(false, 'PREPARE_CLEANUP_REQUIRED', opened.reason)
    }
    check(opened.ok, 'NOT_READY', opened.ok ? undefined : opened.reason)
    tab = opened
    if (host === 'pi') {
      const p = JSON.parse(await waitForFile(proof, 'Pi did not load the Anchor Mate extension'))
      check(p.claim === claim && p.resource === resource && p.workspace === intent.workspace && p.trackId === trackId &&
        p.generation === generation && p.file === file && p.model === model && (!thinking || p.thinking === thinking), 'LAUNCH_MISMATCH')
    }
  } catch (error) {
    dropKey(key, claim)
    if (tab) {
      try { await surface.release(tab) }
      catch {
        const reason = `Inspect Herdr ${tab.tabId} / ${tab.name} before cleanup`
        const blocked = await surface.inspect(tab).catch(() => 'unknown') === 'blocked'
        retain({ terminal: descriptor(tab), resumeHandle: handle(), reason, ...(blocked && { blocked: true }) })
        check(false, 'PREPARE_CLEANUP_REQUIRED', reason)
      }
    }
    if (file && !saved && !(error instanceof Fault && error.code === 'PREPARE_CLEANUP_REQUIRED')) unlinkSync(file)
    throw error
  } finally { if (existsSync(proof)) unlinkSync(proof) }
  const owned = tab
  const terminal = descriptor(owned)
  const resumeHandle = handle()
  const blocked = { state: 'blocked', reason: `Inspect Herdr ${owned.tabId} / ${owned.name}: approval or question requires a human decision.` } as const
  let state: Observation = { state: 'idle' }
  let released = false
  async function release() {
    if (released) return
    check(policy() !== 'disabled', 'PRESENCE_UNKNOWN')
    await surface.release(owned)
    dropKey(key, claim)
    released = true
  }
  return {
    evidence: { ...intent, resumeHandle, claim, terminal },
    observe: () => state,
    async refresh() {
      if (policy() === 'disabled') {
        state = { state: 'unknown', reason: `Herdr ${owned.tabId}: disabled or session changed`, disabled: true }
        return
      }
      const health = await surface.inspect(owned).catch(() => 'unknown')
      state = health === 'idle' || health === 'busy' ? { state: health }
        : health === 'blocked' ? blocked
          : { state: 'unknown', reason: `Herdr ${owned.tabId}: ${health}`, ...(health === 'missing' && { missing: true }) }
    },
    async deliver(packet) {
      if (policy() !== 'enabled') return { status: 'rejected', reason: 'Terminal or model access disabled' }
      if (packet.mode === 'steer') return { status: 'rejected', reason: 'Herdr cannot address an exact active turn' }
      // Pi's first authenticated snapshot activates the role loadout after commit. Do not race its arrival.
      if (host === 'pi') {
        const online = await waitForFile(`${key}.online`, 'Pi has not activated the bound Mate tools')
        check(online === resource, 'STALE_BINDING')
      }
      const text = [
        `Anchor Mate ${trackId} g${generation}. Context-Only batch; never an approval. Verify station and read this batch in full.`,
        host === 'pi' ? `Call anchor_identity, anchor_mailbox_review(batchId=${packet.batchId}), then anchor_mailbox_ack with all item IDs.`
          : `Run anchor identity; anchor session set ${trackId} --conversation "$ANTIGRAVITY_CONVERSATION_ID"; anchor mailbox review ${packet.batchId}. Then anchor mailbox ack <all item IDs>.`,
        'Check authority separately. Report before returning; user and firstmate are distinct targets. ACK is not settlement.',
      ].join('\n')
      const deferred = await surface.prompt(owned, text)
      if (!deferred) return { status: 'accepted' }
      state = deferred === 'blocked' ? blocked : { state: 'busy' }
      return { status: 'not-sent', reason: deferred === 'blocked' ? blocked.reason : 'Terminal became busy before submission' }
    },
    async abandon() {
      await release()
      if (!saved && file && existsSync(file)) unlinkSync(file)
    },
    release,
  }
}
