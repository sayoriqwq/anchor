// North@3581870 surface#focus, #branch. No model calls, no station privilege from a session marker.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isAbsolute } from 'node:path'
import { branchInstructions, firstmateInstructions, mateInstructions } from '../client/message.js'
import { toolDisplay } from '../client/tools.js'
import { executeBranch } from '../surface/branch.js'
import { findInitializedWorkspace } from '../surface/config.js'
import { discussion, promote, receiveDiscussions, returnDiscussion, type Discussion, type MateConnection } from '../surface/discussion.js'
import { requireThat as check } from '../wire/schema.js'
import { surface } from './crew.js'

const focusKey = 'anchor.focus'
export function conversation(pi: ExtensionAPI, station: () => { workspace: string; trackId?: string } | undefined,
  enroll: (ctx: ExtensionContext, m: MateConnection) => void) {
  let branch: Discussion | undefined
  let ctx: ExtensionContext | undefined
  let timer: NodeJS.Timeout | undefined
  let topic: string | undefined
  let initialized = false
  function render() {
    if (ctx?.hasUI) ctx.ui.setWidget?.('anchor-focus', topic ? [`Focus · ${topic}`] : undefined)
  }
  function setFocus(raw: string | null) {
    initialized = true
    topic = raw?.trim() || undefined
    pi.appendEntry(focusKey, { topic: topic ?? null })
    render()
  }
  function watch(root: string) {
    if (timer || !ctx || !isAbsolute(root)) return
    const id = ctx.sessionManager.getSessionId()
    const receive = () => {
      try {
        receiveDiscussions(root, id, content => pi.sendMessage({ customType: 'anchor.conclusion', content,
          display: true, details: { authority: 'Context-Only' } }, { triggerTurn: false }))
      } catch (error) {
        clearInterval(timer); timer = undefined
        if (ctx?.hasUI) ctx.ui.notify(String(error), 'warning')
      }
    }
    timer = setInterval(receive, 2000).unref()
    receive()
  }
  pi.on('before_agent_start', event => {
    const active = station()
    const instructions = active?.trackId ? `${mateInstructions}\nTrack: ${active.trackId}` : active ? firstmateInstructions
      : branch ? branchInstructions : undefined
    if (!instructions) return undefined
    return { systemPrompt: `${event.systemPrompt}\n\n${instructions}${topic ? `\nFocus (Context-Only): ${JSON.stringify(topic)}` : ''}` }
  })
  pi.registerTool({ name: 'anchor_focus', label: 'anchor_focus', ...toolDisplay('anchor_focus'), defaultActive: false,
    description: 'Set the local foreground topic only when the user changes focus. Background updates must not change it.',
    parameters: { type: 'object', properties: { topic: { type: 'string', maxLength: 240 } }, required: ['topic'], additionalProperties: false } as never,
    async execute(_, input: { topic: string }) {
      check(station() && ctx, 'NOT_ACTIVE')
      setFocus(input.topic)
      return { content: [{ type: 'text', text: topic ?? 'Focus cleared' }], details: { topic } }
    },
  })
  pi.registerCommand('branch', {
    description: 'Discussion: /branch [--keep] TOPIC | --return CONCLUSION | --promote TRACK',
    async handler(raw, current) {
      const args = raw.trim()
      if (/^--(return|promote)(\s|$)/.test(args)) {
        check(branch && !station() && current.sessionManager.getSessionId() === branch.session, 'FORBIDDEN')
        if (args.startsWith('--return')) {
          returnDiscussion(branch, args.slice(8).trim())
          if (current.hasUI) current.ui.notify('Conclusion queued for the source session (Context-Only).', 'info')
        } else {
          const source = branch
          const m = await promote(source, current, args.slice(9).trim())
          check(branch === source && current.sessionManager.getSessionId() === source.session, 'SESSION_CHANGED')
          enroll(current, m)
          branch = undefined
          current.ui.notify(`Enrolled as ${m.trackId} / mate · parked · pull and read the Brief.`, 'info')
        }
        return
      }
      const active = station()
      const root = active?.workspace ?? branch?.root ?? findInitializedWorkspace(current.cwd) ?? current.cwd
      check(isAbsolute(root), 'WORKSPACE_REQUIRED')
      const result = await executeBranch({ rawArgs: args, ctx: current, workspaceRoot: root,
        ...(active && { originStation: active.trackId ?? 'firstmate' }), herdr: surface() })
      if (result.sessionFile) watch(root)
      if (current.hasUI) current.ui.notify(result.message, result.ok ? 'info' : 'warning')
    },
  })
  return {
    watch,
    start(current: ExtensionContext) {
      clearInterval(timer); timer = undefined
      ctx = current
      branch = undefined // Hold branch privileges until identity has ruled out an earlier enrollment.
      const candidate = discussion(current)
      const entries = current.sessionManager.getEntries?.() ?? []
      const saved = entries.findLast(e => e.type === 'custom' && e.customType === focusKey)
      const value = saved?.type === 'custom' ? (saved.data as { topic?: unknown })?.topic : undefined
      topic = typeof value === 'string' ? value : undefined
      initialized = !!saved
      render()
      return candidate
    },
    allowDiscussion(candidate: Discussion) {
      branch = candidate
      watch(candidate.root)
    },
    initial(title: string) { if (!initialized) setFocus(title) },
    focus(current: ExtensionContext, input: string) {
      ctx = current
      if (input) setFocus(input === 'clear' ? null : input)
      if (current.hasUI) current.ui.notify(topic ? `Focus · ${topic}` : 'Focus: (none)', 'info')
    },
    close() {
      clearInterval(timer); timer = undefined
      if (ctx?.hasUI) ctx.ui.setWidget?.('anchor-focus', undefined)
      ctx = undefined; branch = undefined; topic = undefined; initialized = false
    },
  }
}
