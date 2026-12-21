// Explicit open only. Mate lifecycle is always routed via Wire.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { decode, requireThat as check, ViewSummary } from '../wire/schema.js'
import { start } from '../client/start.js'
import { call, readSecretFile } from '../client/wire.js'
import {
  loadGlobalConfig, piPackagePath, resolveRolePreset, resolveRuntimeSocket, resolveWorkspaceAddress,
  type AgyEffortLevel, type HostKind, type ThinkingLevel,
} from './config.js'
import { createHerdrSurface, type HerdrSurface } from './herdr.js'
import { openMate, type InteractiveProcessRunner } from './mate.js'

export interface OpenOptions {
  workspace?: string; trackId?: string; takeoverNew?: boolean; preset?: string; host?: HostKind; model?: string
  thinking?: ThinkingLevel; effort?: AgyEffortLevel; headless?: boolean; interactive?: boolean; conversationId?: string
  dryRun?: boolean; herdr?: HerdrSurface; runLocal?: InteractiveProcessRunner
}
export async function openStation(options: OpenOptions) {
  const cfg = loadGlobalConfig()
  const { runtime, socketPath } = resolveRuntimeSocket()
  const workspace = resolveWorkspaceAddress(options.workspace)
  check(!process.env.ANCHOR_AUTH_FILE, 'FORBIDDEN', 'Do not open an operator session from a Mate binding')
  await start(runtime)
  const operatorFile = join(runtime, 'operator.key')
  check(existsSync(operatorFile), 'INSECURE_OPERATOR_KEY')
  const access = { socketPath, secret: readSecretFile(operatorFile, 'INSECURE_OPERATOR_KEY', 'INVALID_OPERATOR_KEY') }
  if (options.trackId) return openMate({ ...options, trackId: options.trackId, workspace, access, config: cfg })
  const viewReply = await call(access, { workspace, command: { verb: 'view' } })
  check(viewReply.state === 'read', 'BAD_SNAPSHOT')
  const view = decode(ViewSummary)(viewReply.result)
  const lease = view.lease as { generation: number } | null
  const profile = resolveRolePreset(cfg, 'firstmate', options)
  check((!profile.host || profile.host === 'pi') && !options.headless && !options.effort && !options.conversationId, 'HOST_MISMATCH')
  const agentDir = profile.piAgentDir ?? process.env.PI_CODING_AGENT_DIR
  const args = ['-e', piPackagePath(agentDir)]
  if (profile.model) args.push('--model', profile.model)
  if (profile.thinking) args.push('--thinking', profile.thinking)
  const env = {
    ANCHOR_RUNTIME: runtime, ANCHOR_WORKSPACE: workspace, ANCHOR_OPERATOR_FILE: operatorFile,
    ANCHOR_ROLE: 'firstmate', ANCHOR_AUTOCONNECT: '1', ANCHOR_AUTH_FILE: '', ANCHOR_RESOURCE: '',
    ANCHOR_TAKEOVER: options.takeoverNew && lease ? String(lease.generation) : '',
    ...(agentDir && { PI_CODING_AGENT_DIR: agentDir }),
    ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }),
  }
  const command = ['pi', ...args]
  if (options.dryRun) return { ok: true, mode: 'interactive', host: 'pi', message: command.join(' '), command }
  const herdr = options.herdr ?? createHerdrSurface(cfg.surface)
  if (herdr.enabled) {
    const opened = await herdr.openTab({ workspaceLabel: 'firstmate', tabLabel: 'firstmate', cwd: workspace, command, env, focus: false })
    check(opened.ok, 'HOST_FAILURE', opened.ok ? undefined : opened.reason)
    return { ok: true, mode: 'interactive', host: 'pi', herdr: opened, message: `Opened Firstmate in Herdr tab ${opened.tabId}.` }
  }
  check(options.runLocal || (process.stdin.isTTY && process.stdout.isTTY), 'NOT_READY', 'Opening local Pi requires an interactive terminal')
  const local = { cwd: workspace, env: { ...process.env, ...env } }
  const res = options.runLocal ? options.runLocal('pi', args, local) : spawnSync('pi', args, { ...local, stdio: 'inherit' })
  if (res.error) throw res.error
  check(res.status === 0, 'HOST_FAILURE', `Pi Firstmate failed (${res.status ?? 'signal'})`)
  return { ok: true, mode: 'interactive', host: 'pi', message: 'Pi Firstmate exited (code 0).' }
}
