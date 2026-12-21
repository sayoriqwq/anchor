// North@3581870 projects/anchor/{architecture#transport,surface#surface} — strictly opt-in Herdr container adapter.
// When surface.terminal !== 'herdr', performs ZERO probes and ZERO process spawns.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { SurfaceConfig } from './config.js'

const execFileAsync = promisify(execFile)

export type HerdrRunner = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
export interface HerdrTabSpec {
  readonly workspaceLabel: string
  readonly tabLabel: string
  readonly cwd: string
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly focus?: boolean
}
export interface HerdrStatus {
  readonly enabled: boolean
  readonly available: boolean
  readonly socket?: string
  readonly reason?: string
}
export interface HerdrSurface {
  readonly enabled: boolean
  status(): Promise<HerdrStatus>
  notify(title: string, body: string, level: 'request' | 'done'): Promise<boolean>
  openTab(spec: HerdrTabSpec): Promise<{ ok: true; workspaceId: string; tabId: string; paneId: string } | { ok: false; reason: string }>
  focusTab(tabId: string): Promise<boolean>
  closeTab(tabId: string): Promise<boolean>
}

function defaultRunner(session?: string): HerdrRunner {
  return async args => {
    const fullArgs = session ? ['--session', session, ...args] : [...args]
    const env = { ...process.env }
    if (session) delete env.HERDR_SOCKET_PATH
    const { stdout, stderr } = await execFileAsync('herdr', fullArgs, { env, timeout: 8_000 })
    return { stdout, stderr }
  }
}
function parseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
  } catch { return undefined }
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function createHerdrSurface(config: SurfaceConfig, runner?: HerdrRunner): HerdrSurface {
  if (config.terminal !== 'herdr') {
    return {
      enabled: false,
      status: async () => ({ enabled: false, available: false, reason: 'disabled' }),
      notify: async () => false,
      openTab: async () => ({ ok: false, reason: 'Herdr surface disabled (surface.terminal = none)' }),
      focusTab: async () => false,
      closeTab: async () => false,
    }
  }
  const run = runner ?? defaultRunner(config.herdrSession)
  return {
    enabled: true,
    async status() {
      try {
        const { stdout } = await run(['status', 'server', '--json'])
        const data = parseJson(stdout)
        const running = data?.running === true
        const socket = str(data?.socket)
        return { enabled: true, available: running, ...(socket && { socket }), ...(!running && { reason: 'server not running' }) }
      } catch (error) {
        return { enabled: true, available: false, reason: String(error) }
      }
    },
    async notify(title, body, level) {
      try {
        await run(['notification', 'show', '--body', body, '--sound', level, title])
        return true
      } catch { return false }
    },
    async openTab(spec) {
      try {
        let workspaceId: string | undefined
        try {
          const snap = parseJson((await run(['api', 'snapshot'])).stdout)
          const res = snap?.result as { snapshot?: { workspaces?: Array<{ workspace_id?: string; label?: string }> } } | undefined
          workspaceId = res?.snapshot?.workspaces?.find(w => w.label === spec.workspaceLabel)?.workspace_id
        } catch { /* fall through to workspace create */ }
        const envArgs = Object.entries(spec.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`])
        const focusFlag = spec.focus ? '--focus' : '--no-focus'
        let tabId: string | undefined
        let paneId: string | undefined
        if (!workspaceId) {
          const created = parseJson((await run([
            'workspace', 'create', '--cwd', spec.cwd, '--label', spec.workspaceLabel, focusFlag, ...envArgs,
          ])).stdout)
          const r = created?.result as {
            workspace?: { workspace_id?: string }; tab?: { tab_id?: string }; root_pane?: { pane_id?: string }
          } | undefined
          workspaceId = str(r?.workspace?.workspace_id)
          tabId = str(r?.tab?.tab_id)
          paneId = str(r?.root_pane?.pane_id)
          if (tabId && spec.tabLabel) {
            await run(['tab', 'rename', tabId, spec.tabLabel]).catch(() => undefined)
          }
        } else {
          const created = parseJson((await run([
            'tab', 'create', '--workspace', workspaceId, '--cwd', spec.cwd, '--label', spec.tabLabel, focusFlag, ...envArgs,
          ])).stdout)
          const r = created?.result as { tab?: { tab_id?: string }; root_pane?: { pane_id?: string } } | undefined
          tabId = str(r?.tab?.tab_id)
          paneId = str(r?.root_pane?.pane_id)
        }
        if (!workspaceId || !tabId || !paneId) return { ok: false, reason: 'Unexpected Herdr create response' }
        if (spec.command.length) {
          await run(['pane', 'run', paneId, ...spec.command])
        }
        return { ok: true, workspaceId, tabId, paneId }
      } catch (error) {
        return { ok: false, reason: String(error) }
      }
    },
    async focusTab(tabId) {
      try { await run(['tab', 'focus', tabId]); return true } catch { return false }
    },
    async closeTab(tabId) {
      try { await run(['tab', 'close', tabId]); return true } catch { return false }
    },
  }
}
