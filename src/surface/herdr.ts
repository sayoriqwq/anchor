// North projects/anchor/surface: a terminal is optional. Never submit shell text or infer conversation IDs.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { requireThat as check } from '../wire/schema.js'
import type { SurfaceConfig } from './config.js'

const exec = promisify(execFile)
// Herdr 0.9.5 / protocol 22: [a-z][a-z0-9_-]{0,31}, unique among live agents.
export function herdrAgentName(resource: string) {
  return `anc-${createHash('sha256').update(resource).digest('hex').slice(0, 28)}`
}
export type HerdrRunner = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
export interface HerdrTabSpec {
  readonly workspaceLabel: string
  readonly tabLabel: string
  readonly cwd: string
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly display?: string
  readonly resource?: string
  readonly focus?: false // navigation is a separate, explicit user action
}
interface Pane { workspace_id: string; tab_id: string; pane_id: string; terminal_id: string; agent?: string; display_agent?: string }
interface Agent extends Pane { name?: string; agent_status: string; interactive_ready?: boolean; launch_pending?: boolean }
interface Snapshot {
  workspaces: { workspace_id: string; label: string }[]
  panes: Pane[]
  agents: Agent[]
}
export interface Tab { workspaceId: string; tabId: string; paneId: string; terminalId: string; name: string; host: string }
export type Health = 'idle' | 'busy' | 'blocked' | 'missing' | 'unknown'
export interface HerdrSurface {
  readonly enabled: boolean
  status(): Promise<{ enabled: boolean; available: boolean; socket?: string; reason?: string }>
  notify(title: string, body: string, level: 'request' | 'done'): Promise<boolean>
  openTab(spec: HerdrTabSpec): Promise<({ ok: true } & Tab) | { ok: false; reason: string; residual?: Tab; blocked?: true }>
  metadata(pane: string, display?: string): Promise<boolean>
  inspect(tab: Tab): Promise<Health>
  prompt(tab: Tab, text: string): Promise<void | 'blocked' | 'busy'>
  focusTab(tabId: string): Promise<boolean>
  focusStation(display: string, resource?: string): Promise<boolean>
  release(tab: Tab): Promise<void>
}
function defaultRunner(session?: string): HerdrRunner {
  return async args => {
    const env = { ...process.env }
    if (session) delete env.HERDR_SOCKET_PATH
    const { stdout, stderr } = await exec('herdr', session ? ['--session', session, ...args] : [...args],
      { env, timeout: args[1] === 'start' ? 35_000 : 8_000, maxBuffer: 8 * 1024 * 1024 })
    return { stdout, stderr }
  }
}
// Herdr 22: only a server rejection (exit 1, error_response on stderr) can prove zero input.
function blockedBeforeInput(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, killed, signal, timedOut, stdout, stderr } = error as Record<string, unknown>
  if (code !== 1 || killed || signal || timedOut || stdout !== '' || typeof stderr !== 'string') return false
  try {
    const reply = JSON.parse(stderr)
    return typeof reply?.id === 'string' && !('result' in reply) && reply.error?.code === 'agent_blocked' &&
      typeof reply.error.message === 'string'
  } catch { return false }
}
export function createHerdrSurface(config: SurfaceConfig, runner?: HerdrRunner): HerdrSurface {
  const enabled = config.terminal === 'herdr'
  const run = runner ?? defaultRunner(config.herdrSession)
  async function request(args: string[]) {
    check(enabled, 'MANAGED_UNAVAILABLE', 'Herdr disabled')
    const { stdout } = await run(args)
    const reply = JSON.parse(stdout)
    check(reply?.result && !reply.error, 'HOST_FAILURE', `Herdr ${args[0]} ${args[1]} failed`)
    return reply.result
  }
  async function snapshot(): Promise<Snapshot> {
    const s = (await request(['api', 'snapshot'])).snapshot
    check(Array.isArray(s?.panes) && Array.isArray(s.agents) && Array.isArray(s.workspaces), 'BAD_SNAPSHOT')
    return s
  }
  async function action(args: string[]) {
    if (!enabled) return false
    try { await request(args); return true } catch { return false }
  }
  function matches(p: Pane, tab: Tab) {
    return p.workspace_id === tab.workspaceId && p.tab_id === tab.tabId && p.pane_id === tab.paneId &&
      p.terminal_id === tab.terminalId && p.agent === tab.host
  }
  async function inspect(tab: Tab): Promise<Health> {
    if (!enabled) return 'unknown'
    const s = await snapshot()
    const panes = s.panes.filter(p => p.tab_id === tab.tabId)
    const named = s.agents.filter(a => a.name === tab.name)
    if (!panes.length && !named.length && !s.panes.some(p => p.terminal_id === tab.terminalId)) return 'missing'
    if (panes.length !== 1 || !matches(panes[0]!, tab)) return 'unknown'
    const agent = named[0]
    if (!agent || named.length !== 1 || !matches(agent, tab)) return 'unknown'
    if (agent.agent_status === 'blocked') return 'blocked'
    if (agent.launch_pending) return 'unknown'
    if (agent.agent_status === 'working') return 'busy'
    return agent.interactive_ready !== false && ['idle', 'done'].includes(agent.agent_status) ? 'idle' : 'unknown'
  }
  async function metadata(pane: string, display?: string) {
    if (!enabled) return false
    try {
      const { stdout, stderr } = await run(['pane', 'report-metadata', pane, '--source', 'anchor',
        ...(display ? ['--display-agent', display] : ['--clear-display-agent'])])
      // Herdr 0.9.5 exits 0 with both streams empty for this command only. Nonzero exits reject.
      if (stderr !== '') return false
      if (stdout === '') return true
      const reply = JSON.parse(stdout)
      return !!reply?.result && !reply.error
    } catch { return false }
  }
  async function release(tab: Tab) {
    const health = await inspect(tab)
    if (health === 'missing') return
    check(health === 'idle', health === 'busy' || health === 'blocked' ? 'MANAGED_BUSY' : 'UNOWNED_HANDLE')
    await request(['tab', 'close', tab.tabId])
  }
  return {
    enabled, metadata, inspect, release,
    async status() {
      if (!enabled) return { enabled, available: false, reason: 'disabled' }
      try {
        const data = JSON.parse((await run(['status', 'server', '--json'])).stdout)
        return { enabled, available: data.running === true, ...(typeof data.socket === 'string' && { socket: data.socket }) }
      } catch (error) { return { enabled, available: false, reason: String(error) } }
    },
    notify: (title, body, level) => action(['notification', 'show', '--body', body, '--sound', level, title]),
    async openTab(spec) {
      if (!enabled) return { ok: false, reason: 'Herdr disabled' }
      let tab: Tab | undefined
      try {
        const [host, ...argv] = spec.command
        check(host === 'pi' || host === 'agy', 'HOST_MISMATCH')
        const candidates = (await snapshot()).workspaces.filter(w => w.label === spec.workspaceLabel)
        check(candidates.length <= 1, 'HOST_MISMATCH', 'Ambiguous Herdr workspace')
        const ws = candidates[0]
        const target = ws ? ['tab', 'create', '--workspace', ws.workspace_id, '--label', spec.tabLabel]
          : ['workspace', 'create', '--label', spec.workspaceLabel]
        const env = Object.entries(spec.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`])
        const created = await request([...target, '--cwd', spec.cwd, '--no-focus', ...env])
        const workspaceId = ws?.workspace_id ?? created.workspace?.workspace_id
        const tabId = created.tab?.tab_id
        const { pane_id: paneId, terminal_id: terminalId } = created.root_pane ?? {}
        check(workspaceId && tabId && paneId && terminalId, 'BAD_SNAPSHOT', 'Missing Herdr launch coordinates')
        const name = herdrAgentName(spec.resource ?? randomUUID())
        tab = { workspaceId, tabId, paneId, terminalId, name, host }
        if (!ws) await request(['tab', 'rename', tabId, spec.tabLabel])
        // Herdr 22 checks this exact agent kind and terminal for interactive readiness before returning.
        const started = await request(['agent', 'start', name, '--kind', host, '--pane', paneId, '--', ...argv])
        check(started.type === 'agent_started' && started.agent?.name === name && matches(started.agent, tab) &&
          Array.isArray(started.argv) && argv.every((arg, i) => started.argv.at(i - argv.length) === arg), 'LAUNCH_MISMATCH')
        check(await inspect(tab) === 'idle', 'NOT_READY')
        check(await metadata(paneId, spec.display ?? spec.tabLabel), 'HOST_FAILURE', 'Cannot mark Herdr station')
        return { ok: true, ...tab }
      } catch (error) {
        if (tab) {
          try {
            // Failed starts may leave only the *new*, still empty shell. Never close a split or replacement.
            const s = await snapshot()
            const panes = s.panes.filter(p => p.tab_id === tab?.tabId)
            const p = panes[0]
            if (p && panes.length === 1 && !p.agent && p.pane_id === tab.paneId && p.terminal_id === tab.terminalId &&
              !s.agents.some(a => a.terminal_id === tab?.terminalId)) await request(['tab', 'close', tab.tabId])
            else if (await inspect(tab) === 'blocked') {
              return { ok: false, blocked: true, residual: tab, reason: `Inspect Herdr ${tab.tabId} / ${tab.name}: startup needs a human decision` }
            } else await release(tab)
          } catch { return { ok: false, reason: `Start failed; inspect ${tab.tabId} / ${tab.name}`, residual: tab } }
        }
        return { ok: false, reason: error instanceof Error && error.name === 'Fault' ? error.message : 'Herdr start or readiness failed' }
      }
    },
    async prompt(tab, text) {
      const health = await inspect(tab)
      if (health === 'blocked' || health === 'busy') return health
      check(health === 'idle', 'NOT_IDLE')
      let result
      try { result = await run(['agent', 'prompt', tab.name, text]) }
      catch (e) {
        if (blockedBeforeInput(e)) return 'blocked'
        throw e // Preserve the original execFile failure for reconciliation, never auto-replay it.
      }
      const { result: receipt, error } = JSON.parse(result.stdout)
      check(!error && receipt?.type === 'agent_prompted' && receipt.agent?.name === tab.name && matches(receipt.agent, tab), 'DELIVERY_UNCERTAIN')
      return undefined
    },
    focusTab: tabId => action(['tab', 'focus', tabId]),
    async focusStation(display, resource) {
      if (!enabled) return false
      const s = await snapshot()
      const name = resource && herdrAgentName(resource)
      const candidates = s.agents.filter(a => a.display_agent === display && (!name || a.name === name))
      const a = candidates[0]
      if (candidates.length !== 1 || !a || a.launch_pending || !a.agent || (name && s.agents.filter(x => x.name === name).length !== 1)) return false
      const panes = s.panes.filter(p => p.tab_id === a.tab_id)
      return panes.length === 1 && panes[0]?.terminal_id === a.terminal_id && panes[0].pane_id === a.pane_id &&
        panes[0].agent === a.agent && action(['tab', 'focus', a.tab_id])
    },
  }
}
