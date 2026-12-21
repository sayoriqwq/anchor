// North@3581870 architecture#client, surface.md — passive load, thin Wire client + full Tier-2 Pi surface.
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { requireThat as check } from '../wire/schema.js'
import { awaitAdmission, deliveryBatchId, message } from '../client/message.js'
import { invoke, tools } from '../client/tools.js'
import { formatViewLines } from '../client/view.js'
import { call, digest, readSecretFile, socketPathFor } from '../client/wire.js'
import { runAutoBackground } from '../surface/background.js'
import { executeBranch } from '../surface/branch.js'
import {
  defaultRuntimeDir, findInitializedWorkspace, loadGlobalConfig, resolveWorkspaceAddress,
} from '../surface/config.js'
import { createHerdrSurface } from '../surface/herdr.js'
import { createAnchorOverlay, type AnchorOverlayHandle } from '../surface/overlay.js'
import { connect, type Firstmate, type Surface } from './firstmate.js'

const FOCUS_ENTRY = 'anchor.focus'
const SUBCOMMANDS = ['connect', 'takeover', 'release', 'view', 'view widget', 'view off', 'focus', 'focus clear']

function resolveOperator(cwd?: string) {
  const { ANCHOR_OPERATOR_FILE: envFile, ANCHOR_RUNTIME: envDir, ANCHOR_WORKSPACE: envWs } = process.env
  if (envFile || envDir || envWs) {
    check(envFile && envDir && envWs && isAbsolute(envFile) && isAbsolute(envDir) && (isAbsolute(envWs) || envWs.startsWith('@')),
      'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
    return { workspace: envWs, access: { socketPath: socketPathFor(envDir), secret: readSecretFile(envFile) } }
  }
  const runtime = defaultRuntimeDir()
  const opFile = join(runtime, 'operator.key')
  check(existsSync(opFile), 'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED', `Operator key missing at ${opFile}; run \`anchor daemon start\` or \`anchor open\`.`)
  const workspace = findInitializedWorkspace(cwd) ?? resolveWorkspaceAddress()
  return { workspace, access: { socketPath: socketPathFor(runtime), secret: readSecretFile(opFile) } }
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
function resolveMateStation() {
  const { ANCHOR_AUTH_FILE: keyFile, ANCHOR_RUNTIME: envDir, ANCHOR_WORKSPACE: envWs,
    ANCHOR_GENERATION: gen, ANCHOR_TRACK: trackId } = process.env
  check(keyFile && envDir && envWs && gen && trackId && isAbsolute(keyFile) && isAbsolute(envDir),
    'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
  return {
    trackId,
    generation: gen,
    workspace: envWs,
    access: { socketPath: socketPathFor(envDir), secret: readSecretFile(keyFile), generation: gen },
  }
}
function registerMateExtension(pi: ExtensionAPI) {
  let seq = 0
  let focusTopic: string | undefined
  const conn = () => {
    const m = resolveMateStation()
    return { workspace: m.workspace, access: m.access }
  }
  const heartbeat = (state: 'idle' | 'busy') => {
    if (process.env.ANCHOR_RESOURCE) return // Managed presence belongs to StationTransport.
    try {
      const m = resolveMateStation()
      seq += 1
      void call(m.access, { workspace: m.workspace, opId: randomUUID(), command: { verb: 'heartbeat', seq, state } }).catch(() => undefined)
    } catch { /* ignore when env missing or daemon temporarily down */ }
  }
  const renderFocus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI || typeof ctx.ui.setWidget !== 'function') return
    ctx.ui.setWidget('anchor-focus', focusTopic ? [`Focus · ${focusTopic}`] : undefined)
  }
  for (const tool of tools('interactive-mate', () => conn())) pi.registerTool(tool)

  pi.registerCommand('anchor', {
    description: 'Anchor Mate: view | pull | focus [topic|clear]',
    async handler(args, ctx) {
      const action = args.trim()
      if (action === 'pull') {
        const reply = await invoke(conn(), 'mailbox.pull', {}, false)
        check(reply.state === 'read', 'BAD_SNAPSHOT')
        const res = reply.result as { queue?: unknown[]; steer?: unknown[] }
        const msg = `Mailbox · queue=${res.queue?.length ?? 0}, steer=${res.steer?.length ?? 0}`
        if (ctx.hasUI) ctx.ui.notify(msg, 'info')
        return
      }
      if (action === 'view' || action === 'view widget' || action === 'view off') {
        if (action === 'view off') {
          if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', undefined)
          return
        }
        const reply = await invoke(conn(), 'view', {}, false)
        check(reply.state === 'read', 'BAD_SNAPSHOT')
        const lines = formatViewLines(reply.result)
        if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', lines)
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
      check(false, 'INVALID_FIELDS', 'Expected view, pull, or focus')
    },
  })
  pi.on('session_start', (_event, ctx) => {
    focusTopic = savedFocus(ctx)
    renderFocus(ctx)
    if (process.env.ANCHOR_AUTOCONNECT === '1') {
      const m = resolveMateStation()
      const resource = process.env.ANCHOR_RESOURCE
      if (resource) {
        const file = ctx.sessionManager.getSessionFile()
        check(file && file === process.env.ANCHOR_SESSION_FILE && ctx.cwd === m.workspace && ctx.isIdle(), 'SESSION_MISMATCH')
        writeFileSync(`${process.env.ANCHOR_AUTH_FILE}.ready`, JSON.stringify({ resource, file, claim: digest(m.access.secret),
          trackId: m.trackId, generation: Number(m.generation), workspace: process.env.ANCHOR_WORLD,
          model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, thinking: pi.getThinkingLevel() }), { flag: 'wx', mode: 0o600 })
      }
      if (ctx.hasUI) ctx.ui.setStatus('anchor', `mate:${m.trackId}@g${m.generation}`)
      heartbeat('idle')
    }
  })
  pi.on('agent_start', () => heartbeat('busy'))
  pi.on('agent_settled', () => heartbeat('idle'))
}
export default function anchor(pi: ExtensionAPI) {
  if (process.env.ANCHOR_ROLE === 'mate') { registerMateExtension(pi); return }
  let client: Firstmate | undefined
  let epoch = 0
  let cancel = new AbortController()
  let viewVisible = false
  let focusTopic: string | undefined
  let activeOverlay: AnchorOverlayHandle | undefined
  let latestWorkspaceId: string | undefined
  let activeCtx: ExtensionContext | undefined
  const listeners = new Set<(batchId: string) => void>()
  const listen = (onBatch: (batchId: string) => void) => {
    listeners.add(onBatch)
    return () => { listeners.delete(onBatch) }
  }
  function herdrSurface() {
    return createHerdrSurface(loadGlobalConfig().surface)
  }
  function renderFocus(ctx: ExtensionContext) {
    if (!ctx.hasUI || typeof ctx.ui.setWidget !== 'function') return
    ctx.ui.setWidget('anchor-focus', focusTopic ? [`Focus · ${focusTopic}`] : undefined)
  }
  function renderViewWidget(ctx: ExtensionContext, rawView: unknown) {
    const lines = formatViewLines(rawView)
    if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', lines)
    return lines
  }
  function ui(ctx: ExtensionContext, token: number, signal: AbortSignal): Surface {
    return {
      idle: () => token === epoch && ctx.isIdle() && !ctx.hasPendingMessages(),
      status(text) { if (token === epoch && ctx.hasUI) ctx.ui.setStatus('anchor', text) },
      notify(level, count) {
        if (token !== epoch) return
        const text = `Anchor · ${count} ${level} · Inbox`
        const herdr = herdrSurface()
        if (herdr.enabled) void herdr.notify('Anchor Inbox', `${count} ${level} item(s) waiting`, level === 'request' ? 'request' : 'done')
        if (ctx.hasUI) ctx.ui.notify(text, 'info')
      },
      snapshot(view) {
        if (token !== epoch) return
        latestWorkspaceId = view.workspace
        if (activeOverlay) activeOverlay.updateView(view)
        if (viewVisible) renderViewWidget(ctx, view)
      },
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
    activeOverlay = undefined
    const prev = cancel
    cancel = new AbortController()
    prev.abort()
    if ((clearStatus || old) && ctx?.hasUI) {
      ctx.ui.setStatus('anchor', undefined)
      if (typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', undefined)
    }
    await old?.close()
  }
  async function connectNow(ctx: ExtensionContext, takeoverGen?: number) {
    await release()
    const token = epoch
    activeCtx = ctx
    const live = await connect(resolveOperator(ctx.cwd), ctx.sessionManager.getSessionId(),
      ui(ctx, token, cancel.signal), takeoverGen)
    if (token !== epoch) await live.close()
    else client = live
  }
  async function openOverlay(ctx: ExtensionContext) {
    check(client, 'CONNECT_FIRST')
    const fetchView = async () => {
      const reply = await invoke(client!.current(false), 'view', {}, false)
      check(reply.state === 'read', 'BAD_SNAPSHOT')
      return reply.result
    }
    const initial = await fetchView()
    if (!ctx.hasUI || typeof ctx.ui.custom !== 'function') {
      const lines = renderViewWidget(ctx, initial)
      if (ctx.hasUI) ctx.ui.notify(lines[0] ?? 'Anchor view', 'info')
      return
    }
    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
      const handle = createAnchorOverlay({
        initialView: initial,
        theme: { fg: (c, t) => theme.fg(c as Parameters<typeof theme.fg>[0], t), bold: t => theme.bold(t) },
        requestRender: () => tui.requestRender(),
        onClose: () => { activeOverlay = undefined; done(undefined) },
        onRefresh: fetchView,
        onSelectTrack: trackId => `Track ${trackId}: use anchor_view / anchor_tell / anchor_accept`,
      })
      activeOverlay = handle
      return handle
    }, { overlay: true, overlayOptions: { width: '82%', minWidth: 60, maxHeight: '80%', margin: 1, anchor: 'center' } })
      .finally(() => { activeOverlay = undefined })
  }

  pi.registerCommand('anchor', {
    description: 'Anchor: connect | takeover GEN | release | view [widget|off] | focus [topic|clear]',
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase()
      const matches = SUBCOMMANDS.filter(s => s.startsWith(p)).map(value => ({ value, label: value }))
      return matches.length ? matches : null
    },
    async handler(args, ctx) {
      const action = args.trim()
      if (action === 'view' || action === 'view widget' || action === 'view off') {
        if (action === 'view off') {
          viewVisible = false
          if (ctx.hasUI && typeof ctx.ui.setWidget === 'function') ctx.ui.setWidget('anchor-view', undefined)
          return
        }
        check(client, 'CONNECT_FIRST')
        if (action === 'view' && ctx.hasUI && typeof ctx.ui.custom === 'function') {
          await openOverlay(ctx)
          return
        }
        const reply = await invoke(client.current(false), 'view', {}, false)
        check(reply.state === 'read', 'BAD_SNAPSHOT')
        viewVisible = true
        const lines = renderViewWidget(ctx, reply.result)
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
      await connectNow(ctx, takeover ? Number(takeover[1]) : undefined)
    },
  })

  pi.registerCommand('crew', {
    description: 'Open interactive Anchor Inbox / Now overlay (zero model turns)',
    async handler(_args, ctx) { await openOverlay(ctx) },
  })
  if (typeof pi.registerShortcut === 'function') {
    pi.registerShortcut('ctrl+shift+i', {
      description: 'Open Anchor Inbox / Now overlay',
      handler: async ctx => { if (client) await openOverlay(ctx) },
    })
  }
  pi.registerCommand('branch', {
    description: 'Zero-model discussion branch: /branch [--keep] <topic>',
    async handler(args, ctx: ExtensionCommandContext) {
      const conn = client?.current(false)
      const result = await executeBranch({
        rawArgs: args,
        ctx,
        ...(conn && { workspaceRoot: conn.workspace }),
        ...(client && { originStation: client.role }),
        herdr: herdrSurface(),
      })
      if (ctx.hasUI) ctx.ui.notify(result.message, result.ok ? 'info' : 'warning')
    },
  })

  for (const tool of tools('firstmate', write => {
    check(client, 'CONNECT_FIRST')
    return client.current(write)
  })) pi.registerTool(tool)

  // Surface.md#background — Firstmate local 5-second auto-background shell command (never routed through Daemon).
  pi.registerTool({
    name: 'anchor_bash',
    label: 'anchor_bash',
    description: 'Run a local shell command in the Firstmate terminal environment; auto-backgrounds after 5s and reports exit via followUp (online) or Anchor Notice (offline).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        waitMs: { type: 'integer', minimum: 50, maximum: 60000 },
      },
      required: ['command'],
      additionalProperties: false,
    } as never,
    annotations: { readOnlyHint: false, idempotentHint: false },
    async execute(_id, raw: unknown) {
      const input = raw as { command: string; cwd?: string; waitMs?: number }
      check(client, 'CONNECT_FIRST')
      const conn = client.current(true)
      const token = epoch
      let workspaceId = latestWorkspaceId
      if (!workspaceId) {
        const ep = await invoke(conn, 'endpoint', {}, false)
        if (ep.state === 'read' && ep.result && typeof ep.result === 'object' && 'workspace' in ep.result && typeof ep.result.workspace === 'string') {
          workspaceId = ep.result.workspace
          latestWorkspaceId = workspaceId
        }
      }
      check(workspaceId, 'NOT_INITIALIZED')
      const outcome = await runAutoBackground({
        command: input.command,
        cwd: input.cwd ?? activeCtx?.cwd ?? conn.workspace,
        workspaceRoot: conn.workspace,
        workspaceId,
        socketPath: conn.access.socketPath,
        ...(input.waitMs !== undefined && { waitMs: input.waitMs }),
        isActive: () => token === epoch && Boolean(client),
        onActiveExit: receipt => {
          pi.sendMessage({
            customType: 'anchor.background',
            content: `Background command finished (exit ${receipt.exitCode ?? receipt.signal}): ${receipt.command}\nLog: ${receipt.logPath}\n${receipt.tail}`,
            details: { ...receipt, authority: 'Context-Only' },
            display: true,
          }, { triggerTurn: true, deliverAs: 'followUp' })
        },
      })
      return { content: [{ type: 'text' as const, text: JSON.stringify(outcome) }], details: outcome }
    },
  })

  pi.on('session_start', async (_event, ctx) => {
    activeCtx = ctx
    focusTopic = savedFocus(ctx)
    renderFocus(ctx)
    // Passive by default: auto-connect ONLY when explicitly launched by `anchor open` (ANCHOR_AUTOCONNECT=1).
    if (process.env.ANCHOR_AUTOCONNECT === '1' && !client) {
      const rawTakeover = process.env.ANCHOR_TAKEOVER
      const takeover = rawTakeover && /^[1-9]\d*$/.test(rawTakeover) ? Number(rawTakeover) : undefined
      await connectNow(ctx, takeover)
    }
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
