// North@3581870 architecture#client, surface.md. Passive package load. Only Wire grants station authority.
import { existsSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { decode, requireThat as check, ViewSummary } from '../wire/schema.js'
import { awaitAdmission, deliveryBatchId, message } from '../client/message.js'
import { invoke, toolDisplay, tools, type Connection } from '../client/tools.js'
import { digest, readSecretFile, socketPathFor, watch } from '../client/wire.js'
import { activeJobs, runAutoBackground, stopJob } from '../surface/background.js'
import { defaultRuntimeDir, findInitializedWorkspace, resolveWorkspaceAddress } from '../surface/config.js'
import { enrollment, type MateConnection } from '../surface/discussion.js'
import { conversation } from './conversation.js'
import { crew, displayRole, surface } from './crew.js'
import { connect, type Firstmate, type Surface } from './firstmate.js'

function resolveOperator(cwd: string) {
  const { ANCHOR_OPERATOR_FILE: file, ANCHOR_RUNTIME: runtime, ANCHOR_WORKSPACE: ws } = process.env
  check(!process.env.ANCHOR_AUTH_FILE, 'FORBIDDEN')
  if (file || runtime || ws) {
    check(file && runtime && ws && isAbsolute(file) && isAbsolute(runtime) && (isAbsolute(ws) || ws.startsWith('@')),
      'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
    return { workspace: resolveWorkspaceAddress(ws), access: { socketPath: socketPathFor(runtime), secret: readSecretFile(file) } }
  }
  const dir = defaultRuntimeDir()
  const key = join(dir, 'operator.key')
  check(existsSync(key), 'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED', `Missing ${key}; run anchor daemon start.`)
  return { workspace: findInitializedWorkspace(cwd) ?? resolveWorkspaceAddress(),
    access: { socketPath: socketPathFor(dir), secret: readSecretFile(key) } }
}
function resolveMate(ctx: ExtensionContext, pi: ExtensionAPI): MateConnection {
  const { ANCHOR_AUTH_FILE: key, ANCHOR_RUNTIME: dir, ANCHOR_WORKSPACE: workspace, ANCHOR_RESOURCE: resource,
    ANCHOR_GENERATION: generation, ANCHOR_TRACK: trackId } = process.env
  check(key && dir && workspace && generation && trackId && isAbsolute(key) && isAbsolute(dir), 'EXPLICIT_ANCHOR_CONFIGURATION_REQUIRED')
  const access = { socketPath: socketPathFor(dir), secret: readSecretFile(key), generation }
  if (resource) {
    const file = ctx.sessionManager.getSessionFile()
    check(file && file === process.env.ANCHOR_SESSION_FILE && ctx.cwd === workspace && ctx.isIdle(), 'SESSION_MISMATCH')
    if (!existsSync(`${key}.online`)) writeFileSync(`${key}.ready`, JSON.stringify({ resource, file, claim: digest(access.secret), trackId,
      generation: Number(generation), workspace: process.env.ANCHOR_WORLD,
      model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, thinking: pi.getThinkingLevel() }), { flag: 'wx', mode: 0o600 })
  }
  return { trackId, generation, workspace, access }
}
export default function anchor(pi: ExtensionAPI) {
  let client: Firstmate | undefined
  let mate: MateConnection | undefined
  let activeCtx: ExtensionContext | undefined
  let workspaceId: string | undefined
  let branch = false
  let online = false
  let heartbeatSeq = 0
  let companionPulse: ((state: 'idle' | 'busy') => void) | undefined
  let named = false
  let cancel = new AbortController()
  const mateLaunch = process.env.ANCHOR_ROLE === 'mate'
  const listeners = new Set<(batchId: string) => void>()
  const listen = (fn: (batchId: string) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const panel = crew(pi, () => mate ?? client?.current(false))
  const ctxTools = conversation(pi, () => online ? mate ?? (client?.role === 'firstmate' ? client.current(false) : undefined) : undefined, attachMate)
  const registered = new Set<string>()
  function loadout(role?: 'firstmate' | 'observer' | 'mate') {
    const names: string[] = []
    if (role && role !== 'observer') names.push('anchor_focus')
    if (role === 'firstmate') names.push('anchor_bash')
    for (const tool of role === 'mate' ? mateTools : fmTools) {
      if (!registered.has(tool.name)) {
        pi.registerTool({ ...tool, defaultActive: false })
        registered.add(tool.name)
      }
      if (role && (role !== 'observer' || tool.name === 'anchor_view')) names.push(tool.name)
    }
    if (!pi.getActiveTools || !pi.setActiveTools) return
    const active = pi.getActiveTools()
    const next = [...active.filter(n => !n.startsWith('anchor_')), ...names]
    if (active.length !== next.length || next.some(n => !active.includes(n))) pi.setActiveTools(next)
  }
  function current(write: boolean): Connection {
    if (mate) { check(online, 'NOT_ACTIVE'); return mate }
    check(client, 'CONNECT_FIRST')
    return client.current(write)
  }
  const mateTools = tools('interactive-mate', current)
  const fmTools = mateLaunch ? [] : tools('firstmate', current)
  for (const tool of mateLaunch ? mateTools : fmTools) {
    pi.registerTool({ ...tool, defaultActive: false }); registered.add(tool.name)
  }
  function name(session: string, display: string) {
    named = true
    if (pi.getSessionName?.() !== session) pi.setSessionName?.(session)
    displayRole(display)
  }
  function stale(ctx: ExtensionContext) {
    online = false
    loadout()
    if (ctx.hasUI) ctx.ui.setStatus('anchor', 'stale · ◎ crew ?')
  }
  function ui(ctx: ExtensionContext, signal: AbortSignal): Surface {
    return {
      idle: () => !signal.aborted && ctx.isIdle() && !ctx.hasPendingMessages(),
      status(text) {
        if (signal.aborted) return
        if (text.startsWith('stale')) return stale(ctx)
        if (text === 'firstmate' || text === 'observer') {
          if (!online && text === 'firstmate') name('firstmate', 'firstmate')
          if (!online) loadout(text)
          online = true
        }
      },
      notify(level, count) {
        if (signal.aborted) return
        void surface().notify('Anchor Inbox', `${count} ${level} item(s) waiting`, level === 'request' ? 'request' : 'done')
        if (ctx.hasUI) ctx.ui.notify(`Anchor · ${count} ${level} · Inbox`, 'info')
      },
      snapshot(view) {
        if (signal.aborted) return
        workspaceId = view.workspace
        panel.update(ctx, view)
      },
      inject(batchId, items) {
        check(!signal.aborted, 'SESSION_CHANGED')
        return awaitAdmission(listen, () => {
          pi.sendMessage(message(batchId, items), { triggerTurn: true, deliverAs: 'followUp' })
        }, batchId, 3000, signal)
      },
    }
  }
  async function release(ctx?: ExtensionContext) {
    const old = client
    cancel.abort(); cancel = new AbortController()
    online = false; client = undefined; mate = undefined; workspaceId = undefined; companionPulse = undefined
    loadout()
    panel.clear(ctx)
    if (named) { displayRole(); named = false }
    if (old?.role === 'firstmate' && pi.getSessionName?.() === 'firstmate') pi.setSessionName('')
    await old?.close()
  }
  async function connectNow(ctx: ExtensionContext, takeover?: number) {
    check(!mateLaunch && !mate && !branch, 'FORBIDDEN')
    if (client) await release(ctx)
    const { signal } = cancel
    activeCtx = ctx
    const operator = resolveOperator(ctx.cwd)
    const live = await connect(operator, ctx.sessionManager.getSessionId(), ui(ctx, signal), takeover)
    if (signal.aborted) await live.close()
    else { client = live; ctxTools.watch(operator.workspace) }
  }
  // Presence and mail delivery for a managed Mate are owned by StationTransport. This stream only refreshes UI.
  function attachMate(ctx: ExtensionContext, m: MateConnection) {
    mate = m
    const resource = !branch && process.env.ANCHOR_RESOURCE
    const key = process.env.ANCHOR_AUTH_FILE
    const { signal } = cancel
    if (!resource) {
      const beat = (state: 'idle' | 'busy') => {
        if (signal.aborted || !online) return
        heartbeatSeq = Math.max(heartbeatSeq + 1, Date.now())
        void invoke(m, 'heartbeat', { seq: heartbeatSeq, state }, true)
      }
      companionPulse = beat
      const timer = setInterval(() => beat(ctx.isIdle() ? 'idle' : 'busy'), 20_000).unref()
      signal.addEventListener('abort', () => clearInterval(timer), { once: true })
    }
    const monitor = async () => {
      while (!signal.aborted) {
        try {
          await watch(m.access, m.workspace, reply => {
            if (signal.aborted) return
            check(reply.state === 'read', 'UNBOUND')
            const view = decode(ViewSummary)(reply.result)
            const target = view.now.find(t => t && typeof t === 'object' && 'trackId' in t && t.trackId === m.trackId)
            check(view.role === 'mate' && view.station?._tag === 'Mate' && view.station.trackId === m.trackId &&
              target && typeof target === 'object' && 'generation' in target &&
              String(target.generation) === m.generation, 'STALE_BINDING')
            if (!online) {
              name(`mate:${m.trackId}`, `${m.trackId} / mate`)
              ctxTools.initial('title' in target ? String(target.title) : m.trackId)
              loadout('mate')
              if (resource && key && existsSync(key) && !existsSync(`${key}.online`)) {
                writeFileSync(`${key}.online`, resource, { flag: 'wx', mode: 0o600 })
              }
              online = true
              companionPulse?.(ctx.isIdle() ? 'idle' : 'busy')
            }
            panel.update(ctx, view)
          }, signal)
        } catch { /* A new managed session starts before the binding transaction. Wait for actual authority. */ }
        if (!signal.aborted) {
          if (online) stale(ctx)
          await new Promise(resolve => setTimeout(resolve, 300).unref())
        }
      }
    }
    void monitor()
    ctxTools.watch(m.workspace)
  }
  const actions = ['connect', 'takeover', 'release', 'view', 'view widget', 'view off', 'focus', 'focus clear', 'pull', 'jobs', 'stop']
  pi.registerCommand('anchor', {
    description: 'Anchor station: connect | takeover GEN | release | view [widget|off] | focus [topic|clear] | pull | jobs | stop JOB',
    getArgumentCompletions(prefix) {
      const matches = actions.filter(s => s.startsWith(prefix.trim().toLowerCase())).map(value => ({ value, label: value }))
      return matches.length ? matches : null
    },
    async handler(args, ctx) {
      const action = args.trim()
      if (/^view( widget| off)?$/.test(action)) return panel.view(ctx, action)
      if (/^focus( |$)/.test(action)) return ctxTools.focus(ctx, action.slice(5).trim())
      if (action === 'pull') {
        const reply = await invoke(current(false), 'mailbox.pull', {}, false)
        check(reply.state === 'read', 'BAD_SNAPSHOT')
        const mail = reply.result as { queue: unknown[]; steer: unknown[] }
        if (ctx.hasUI) ctx.ui.notify(`Mailbox · queue=${mail.queue.length}, steer=${mail.steer.length} · read before ACK`, 'info')
        return
      }
      check(!mateLaunch && !branch && !mate, 'FORBIDDEN')
      if (action === 'jobs' || action.startsWith('stop ')) {
        const root = current(true).workspace
        const text = action === 'jobs' ? JSON.stringify(activeJobs(root)) : stopJob(root, action.slice(5).trim()) ? 'Stop requested' : 'Not an owned active job'
        if (ctx.hasUI) ctx.ui.notify(text, 'info')
        return
      }
      const takeover = /^takeover ([1-9]\d*)$/.exec(action)
      check(action === 'release' || action === 'connect' || takeover, 'EXPECTED_CONNECT_TAKEOVER_OR_RELEASE')
      if (action === 'release') return release(ctx)
      check(!client || client.role === 'observer' || !takeover, 'ALREADY_ACTIVE')
      await connectNow(ctx, takeover ? Number(takeover[1]) : undefined)
    },
  })
  pi.registerCommand('takeover', { description: 'Replace this idle station with a new context', async handler(_, ctx) {
    check(ctx.isIdle() && !ctx.hasPendingMessages() && online, 'NOT_IDLE')
    if (mate) {
      check(process.env.ANCHOR_RESOURCE, 'FORBIDDEN', 'Companions require an explicit handover invitation.')
      const reply = await invoke(mate, 'assignment.refresh', { trackId: mate.trackId, expectedGeneration: Number(mate.generation) }, true)
      check(reply.state === 'committed', 'NOT_READY', JSON.stringify(reply))
      check((reply.result as { followUp?: { status: string } }).followUp?.status === 'ready', 'REPAIR_REQUIRED', JSON.stringify(reply))
      return
    }
    check(client?.role === 'firstmate', 'NOT_ACTIVE')
    await ctx.newSession({ setup: async sm => { sm.appendCustomEntry('anchor.replacement', { session: sm.getSessionId() }) } })
  } })
  if (!mateLaunch) pi.registerTool({
    name: 'anchor_bash', label: 'anchor_bash', ...toolDisplay('anchor_bash'), defaultActive: false,
    description: 'Run local Bash in the Firstmate environment. After 5s detach and report via followUp or offline Notice.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' },
      waitMs: { type: 'integer', minimum: 50, maximum: 60000 } }, required: ['command'], additionalProperties: false } as never,
    annotations: { readOnlyHint: false, idempotentHint: false },
    async execute(_, input: { command: string; cwd?: string; waitMs?: number }) {
      check(client?.role === 'firstmate' && workspaceId, 'NOT_ACTIVE')
      const conn = client.current(true)
      const { signal } = cancel
      const outcome = await runAutoBackground({
        ...input, cwd: input.cwd ?? activeCtx?.cwd ?? conn.workspace, workspaceRoot: conn.workspace,
        workspaceId, socketPath: conn.access.socketPath,
        isActive: () => !signal.aborted && online && client?.role === 'firstmate',
        onActiveExit: receipt => {
          pi.sendMessage({ customType: 'anchor.background',
            content: `Context-Only · Background command finished (exit ${receipt.exitCode ?? receipt.signal}): ${receipt.command}\nLog: ${receipt.logPath}\n${receipt.tail}`,
            details: { ...receipt, authority: 'Context-Only' }, display: true,
          }, { triggerTurn: true, deliverAs: 'followUp' })
        },
      })
      return { content: [{ type: 'text', text: JSON.stringify(outcome) }], details: outcome }
    },
  })
  pi.on('session_start', async (event, ctx) => {
    activeCtx = ctx
    loadout()
    const discussion = ctxTools.start(ctx)
    branch = !!discussion || process.env.ANCHOR_ROLE === 'discussion'
    if (discussion) {
      const { signal } = cancel
      const bound = await enrollment(discussion)
      if (signal.aborted) return
      if (typeof bound === 'string') {
        if (ctx.hasUI) {
          ctx.ui.setStatus('anchor', `${bound} · read only`)
          ctx.ui.notify(`Anchor enrollment ${bound}. No active station. Reconcile the original Track; do not promote again.`, 'warning')
        }
      } else if (bound) attachMate(ctx, bound)
      else {
        ctxTools.allowDiscussion(discussion)
        name(`branch: ${discussion.topic}`, `~${discussion.topic}`)
      }
      return
    }
    if (branch) return
    const explicit = process.env.ANCHOR_AUTOCONNECT === '1'
    if (mateLaunch) {
      if (explicit) attachMate(ctx, resolveMate(ctx, pi))
      return
    }
    const replacement = event.reason === 'new' && ctx.sessionManager.getEntries().some(e => e.type === 'custom' &&
      e.customType === 'anchor.replacement' && (e.data as { session?: string })?.session === ctx.sessionManager.getSessionId())
    if (replacement || (explicit && !['new', 'resume', 'fork'].includes(event.reason))) {
      const raw = !replacement && event.reason !== 'reload' && process.env.ANCHOR_TAKEOVER
      await connectNow(ctx, raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : undefined)
    }
  })
  function pulse(state: 'idle' | 'busy') {
    client?.pulse()
    companionPulse?.(state)
  }
  pi.on('agent_start', () => pulse('busy'))
  pi.on('agent_settled', () => pulse('idle'))
  pi.on('message_end', ({ message: m }) => {
    const batchId = deliveryBatchId(m)
    if (batchId) for (const fn of listeners) fn(batchId)
  })
  async function shutdown(ctx: ExtensionContext) {
    ctxTools.close()
    await release(ctx)
  }
  async function switchSession(_: unknown, ctx: ExtensionContext) {
    if (mateLaunch && process.env.ANCHOR_RESOURCE) return { cancel: true }
    await shutdown(ctx)
    return undefined
  }
  pi.on('session_before_switch', switchSession)
  pi.on('session_before_fork', switchSession)
  pi.on('session_shutdown', (_, ctx) => shutdown(ctx))
}
