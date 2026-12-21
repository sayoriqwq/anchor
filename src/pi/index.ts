// North@3581870 architecture#client, surface.md — passive load, thin Wire client + zero-model Inbox/Now & Focus widgets.
import { isAbsolute } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { requireThat as check } from '../wire/schema.js'
import { awaitAdmission, deliveryBatchId, message } from '../client/message.js'
import { invoke, tools } from '../client/tools.js'
import { formatViewLines } from '../client/view.js'
import { readSecretFile, socketPathFor } from '../client/wire.js'
import { connect, type Firstmate, type Surface } from './firstmate.js'

const FOCUS_ENTRY = 'anchor.focus'
const SUBCOMMANDS = ['connect', 'takeover', 'release', 'view', 'view off', 'focus', 'focus clear']

function operator() {
  const { ANCHOR_OPERATOR_FILE: file, ANCHOR_RUNTIME: dir, ANCHOR_WORKSPACE: workspace } = process.env
  check(file && dir && workspace && isAbsolute(file) && isAbsolute(dir) && (isAbsolute(workspace) || workspace.startsWith('@')),
    'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
  return { workspace, access: { socketPath: socketPathFor(dir), secret: readSecretFile(file) } }
}
function savedFocus(ctx: ExtensionContext): string | undefined {
  const entries = typeof ctx.sessionManager.getEntries === 'function' ? ctx.sessionManager.getEntries() : []
  let topic: string | undefined
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === FOCUS_ENTRY) {
      const data = entry.data as { topic?: unknown } | undefined
      topic = typeof data?.topic === 'string' && data.topic.trim() ? data.topic.trim() : undefined
    }
  }
  return topic
}
export default function anchor(pi: ExtensionAPI) {
  let client: Firstmate | undefined
  let epoch = 0
  let cancel = new AbortController()
  let viewVisible = false
  let focusTopic: string | undefined
  const listeners = new Set<(batchId: string) => void>()
  const listen = (onBatch: (batchId: string) => void) => {
    listeners.add(onBatch)
    return () => { listeners.delete(onBatch) }
  }
  function renderFocus(ctx: ExtensionContext) {
    if (!ctx.hasUI || typeof ctx.ui.setWidget !== 'function') return
    ctx.ui.setWidget('anchor-focus', focusTopic ? [`Focus · ${focusTopic}`] : undefined)
  }
  function renderView(ctx: ExtensionContext, rawView: unknown) {
    const lines = formatViewLines(rawView)
    if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', lines)
    return lines
  }
  function ui(ctx: ExtensionContext, token: number, signal: AbortSignal): Surface {
    return {
      idle: () => token === epoch && ctx.isIdle() && !ctx.hasPendingMessages(),
      status(text) { if (token === epoch && ctx.hasUI) ctx.ui.setStatus('anchor', text) },
      notify(level, count) { if (token === epoch && ctx.hasUI) ctx.ui.notify(`Anchor · ${count} ${level} · Inbox`, 'info') },
      snapshot(view) { if (token === epoch && viewVisible) renderView(ctx, view) },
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
    viewVisible = false
    const prev = cancel
    cancel = new AbortController()
    prev.abort()
    if ((clearStatus || old) && ctx?.hasUI) {
      ctx.ui.setStatus('anchor', undefined)
      if (typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', undefined)
    }
    await old?.close()
  }
  pi.registerCommand('anchor', {
    description: 'Anchor: connect | takeover GENERATION | release | view [off] | focus [topic|clear]',
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase()
      const matches = SUBCOMMANDS.filter(s => s.startsWith(p)).map(value => ({ value, label: value }))
      return matches.length ? matches : null
    },
    async handler(args, ctx) {
      const action = args.trim()
      if (action === 'view' || action === 'view off') {
        if (action === 'view off') {
          viewVisible = false
          if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', undefined)
          return
        }
        check(client, 'CONNECT_FIRST')
        const reply = await invoke(client.current(false), 'view', {}, false)
        check(reply.state === 'read', 'BAD_SNAPSHOT')
        viewVisible = true
        const lines = renderView(ctx, reply.result)
        if (ctx.hasUI) ctx.ui.notify(lines[0] ?? 'Anchor view updated', 'info')
        return
      }
      if (action === 'focus' || action.startsWith('focus ')) {
        const rest = action.slice(5).trim()
        if (!rest) {
          if (ctx.hasUI) ctx.ui.notify(focusTopic ? `Focus · ${focusTopic}` : 'Focus: (none)', 'info')
          return
        }
        focusTopic = rest === 'clear' ? undefined : rest
        if (typeof pi.appendEntry === 'function') pi.appendEntry(FOCUS_ENTRY, { topic: focusTopic ?? null })
        renderFocus(ctx)
        if (ctx.hasUI) ctx.ui.notify(focusTopic ? `Focus set · ${focusTopic}` : 'Focus cleared', 'info')
        return
      }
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
  pi.on('session_start', (_event, ctx) => {
    focusTopic = savedFocus(ctx)
    renderFocus(ctx)
  })
  pi.on('agent_start', () => client?.pulse())
  pi.on('agent_settled', () => client?.pulse())
  pi.on('message_end', ({ message: m }) => {
    const batchId = deliveryBatchId(m)
    if (batchId) for (const fn of listeners) fn(batchId)
  })
  pi.on('session_before_switch', async (_event, ctx) => {
    focusTopic = undefined
    if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-focus', undefined)
    await release(ctx)
  })
  pi.on('session_before_fork', async (_event, ctx) => { await release(ctx) })
  pi.on('session_shutdown', async (_event, ctx) => { await release(ctx) })
}
