// North@3581870 architecture#client. Loading the package never acquires control or starts a daemon.
import { isAbsolute } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { requireThat as check } from '../wire/schema.js'
import { awaitAdmission, deliveryBatchId, message } from '../client/message.js'
import { tools } from '../client/tools.js'
import { readSecretFile, socketPathFor } from '../client/wire.js'
import { connect, type Firstmate, type Surface } from './firstmate.js'

function operator() {
  const { ANCHOR_OPERATOR_FILE: file, ANCHOR_RUNTIME: dir, ANCHOR_WORKSPACE: workspace } = process.env
  check(file && dir && workspace && isAbsolute(file) && isAbsolute(dir) && (isAbsolute(workspace) || workspace.startsWith('@')),
    'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
  return { workspace, access: { socketPath: socketPathFor(dir), secret: readSecretFile(file) } }
}
export default function anchor(pi: ExtensionAPI) {
  let client: Firstmate | undefined
  let epoch = 0
  let cancel = new AbortController()
  const listeners = new Set<(batchId: string) => void>()
  const listen = (onBatch: (batchId: string) => void) => {
    listeners.add(onBatch)
    return () => { listeners.delete(onBatch) }
  }
  function ui(ctx: ExtensionContext, token: number, signal: AbortSignal): Surface {
    return {
      idle: () => token === epoch && ctx.isIdle() && !ctx.hasPendingMessages(),
      status(text) { if (token === epoch && ctx.hasUI) ctx.ui.setStatus('anchor', text) },
      notify(level, count) { if (token === epoch && ctx.hasUI) ctx.ui.notify(`Anchor · ${count} ${level} · Inbox`, 'info') },
      inject(batchId, items) {
        check(token === epoch, 'SESSION_CHANGED')
        return awaitAdmission(listen, () => {
          pi.sendMessage(message(batchId, items), { triggerTurn: true, deliverAs: 'followUp' })
        }, batchId, 3000, signal)
      },
    }
  }
  async function release(ctx?: ExtensionContext, clearStatus = false) {
    epoch++
    const old = client
    client = undefined
    const prev = cancel
    cancel = new AbortController()
    prev.abort()
    if ((clearStatus || old) && ctx?.hasUI) ctx.ui.setStatus('anchor', undefined)
    await old?.close()
  }
  pi.registerCommand('anchor', {
    description: 'Anchor: connect | takeover GENERATION | release (requires explicit private runtime and workspace)',
    async handler(args, ctx) {
      const action = args.trim()
      const takeover = /^takeover ([1-9]\d*)$/.exec(action)
      check(action === 'release' || action === 'connect' || takeover, 'EXPECTED_CONNECT_TAKEOVER_OR_RELEASE')
      if (action === 'release') { await release(ctx, true); return }
      check(!client || client.role === 'observer' || !takeover, 'ALREADY_ACTIVE')
      await release()
      const token = epoch
      const live = await connect(operator(), ctx.sessionManager.getSessionId(), ui(ctx, token, cancel.signal),
        takeover ? Number(takeover[1]) : undefined)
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
    const batchId = deliveryBatchId(m)
    if (batchId) for (const fn of listeners) fn(batchId)
  })
  pi.on('session_before_switch', async (_event, ctx) => { await release(ctx) })
  pi.on('session_before_fork', async (_event, ctx) => { await release(ctx) })
  pi.on('session_shutdown', async (_event, ctx) => { await release(ctx) })
}
