// North@3581870 architecture#client. Loading the package never acquires control or starts a daemon.
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { requireThat as check } from '../wire/schema.js'
import { message } from '../client/message.js'
import { tools } from '../client/tools.js'
import { connect, type Firstmate, type Surface } from './firstmate.js'

function operator() {
  const { ANCHOR_OPERATOR_FILE: file, ANCHOR_RUNTIME: dir, ANCHOR_WORKSPACE: workspace } = process.env
  check(file && dir && workspace && isAbsolute(file) && isAbsolute(dir) && (isAbsolute(workspace) || workspace.startsWith('@')),
    'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
  const key = lstatSync(file)
  check(key.isFile() && key.uid === process.getuid?.() && !(key.mode & 0o077), 'INSECURE_KEY')
  const secret = readFileSync(file, 'utf8').trim()
  check(/^[0-9a-f]{64}$/.test(secret), 'INVALID_KEY')
  return { workspace, access: { socketPath: join(dir, 'control.sock'), secret } }
}
export default function anchor(pi: ExtensionAPI) {
  let client: Firstmate | undefined
  let epoch = 0
  const awaiting = new Map<string, (status: 'accepted' | 'unknown') => void>()
  function ui(ctx: ExtensionContext, token: number): Surface {
    return {
      idle: () => token === epoch && ctx.isIdle() && !ctx.hasPendingMessages(),
      status(text) { if (token === epoch && ctx.hasUI) ctx.ui.setStatus('anchor', text) },
      notify(level, count) { if (token === epoch && ctx.hasUI) ctx.ui.notify(`Anchor · ${count} ${level} · Inbox`, 'info') },
      inject(batchId, items) {
        check(token === epoch, 'SESSION_CHANGED')
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => done('unknown'), 3000).unref()
          function done(status: 'accepted' | 'unknown') {
            clearTimeout(timeout)
            awaiting.delete(batchId)
            resolve(status)
          }
          awaiting.set(batchId, done)
          try { pi.sendMessage(message(batchId, items), { triggerTurn: true, deliverAs: 'followUp' }) }
          catch (e) { clearTimeout(timeout); awaiting.delete(batchId); reject(e) }
        })
      },
    }
  }
  async function release() {
    epoch++
    const old = client
    client = undefined
    for (const finish of awaiting.values()) finish('unknown')
    await old?.close()
  }
  pi.registerCommand('anchor', {
    description: 'Anchor: connect | takeover GENERATION | release (requires explicit private runtime and workspace)',
    async handler(args, ctx) {
      const action = args.trim()
      const takeover = /^takeover ([1-9]\d*)$/.exec(action)
      check(action === 'release' || action === 'connect' || takeover, 'EXPECTED_CONNECT_TAKEOVER_OR_RELEASE')
      if (action === 'release') { await release(); ctx.ui.setStatus('anchor', undefined); return }
      check(!client || client.role === 'observer' || !takeover, 'ALREADY_ACTIVE')
      await release()
      const token = epoch
      const live = await connect(operator(), ctx.sessionManager.getSessionId(), ui(ctx, token), takeover ? Number(takeover[1]) : undefined)
      if (token !== epoch) await live.close()
      else client = live
    },
  })
  for (const tool of tools('firstmate', write => {
    check(client, 'CONNECT_FIRST')
    return client.current(write)
  })) pi.registerTool(tool)
  pi.on('agent_start', () => client?.pulse())
  pi.on('agent_settled', () => client?.pulse())
  pi.on('message_end', ({ message: m }) => {
    if (m.role !== 'custom' || m.customType !== 'anchor.delivery') return
    const data = m.details
    if (data && typeof data === 'object' && 'batchId' in data && typeof data.batchId === 'string')
      awaiting.get(data.batchId)?.('accepted')
  })
  pi.on('session_shutdown', async () => { await release() })
}
