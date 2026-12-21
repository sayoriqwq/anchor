// Local bootstrap only. No command execution or host lifecycle in the daemon.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { socketPathFor, status } from './wire.js'

const LIVE_ENV_ALLOWLIST = [
  'PATH', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
] as const
function absent(error: unknown) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
}
function daemonEnv(runtime: string): Record<string, string> {
  const base: Record<string, string> = {
    ANCHOR_RUNTIME: runtime, HOME: runtime, TMPDIR: runtime, PI_CODING_AGENT_DIR: join(runtime, 'pi'),
    ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }),
  }
  // Manual start, init and open resolve the same configuration. Private test runtimes never inherit real HOME.
  if (process.env.HOME && !process.env.ANCHOR_RUNTIME) base.HOME = process.env.HOME
  if (process.env.PATH) base.PATH = process.env.PATH
  const live = process.env.ANCHOR_LIVE ?? (process.env.ANCHOR_RUNTIME ? '0' : '1')
  if (live !== '1' || process.env.PI_OFFLINE === '1') return { ...base, PI_OFFLINE: '1' }
  base.ANCHOR_LIVE = '1'
  // A configured interactive terminal uses its own login. Provider secrets are not an implicit daemon grant.
  if (process.env.ANCHOR_LIVE !== '1') return base
  for (const key of LIVE_ENV_ALLOWLIST) {
    const val = process.env[key]
    if (val) base[key] = val
  }
  return base
}
export async function start(runtime: string) {
  const endpoint = socketPathFor(runtime)
  try { return await status(endpoint) } catch (e) { if (!absent(e)) throw e }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../daemon/main.js', import.meta.url))], {
    cwd: '/', detached: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: daemonEnv(runtime),
  })
  let reason = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { reason = (reason + chunk).slice(-1000) })
  child.on('error', error => { reason = String(error) })
  child.unref()
  try {
    for (let i = 0; i < 100; i++) {
      await delay(50)
      try { return await status(endpoint) } catch (e) { if (!absent(e)) throw e }
    }
    throw new Error(reason || 'Daemon did not become ready')
  } finally { child.stderr.destroy() }
}
