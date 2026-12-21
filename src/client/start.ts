// Local bootstrap only. No command execution or host lifecycle in the daemon.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { socketPathFor, status } from './wire.js'

function absent(error: unknown) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
}
export async function start(runtime: string) {
  const endpoint = socketPathFor(runtime)
  try { return await status(endpoint) } catch (e) { if (!absent(e)) throw e }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../daemon/main.js', import.meta.url))], {
    cwd: '/', detached: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ANCHOR_RUNTIME: runtime, HOME: runtime, TMPDIR: runtime, PI_CODING_AGENT_DIR: join(runtime, 'pi'), PI_OFFLINE: '1' },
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
