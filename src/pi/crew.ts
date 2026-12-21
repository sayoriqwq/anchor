import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { invoke, type Connection } from '../client/tools.js'
import { formatViewLines } from '../client/view.js'
import { decode, requireThat as check, ViewSummary } from '../wire/schema.js'
import { createAnchorOverlay, extractRows, navigateStation, type AnchorOverlayHandle } from '../surface/overlay.js'
import { createHerdrSurface } from '../surface/herdr.js'
import { loadGlobalConfig } from '../surface/config.js'

export const surface = () => createHerdrSurface(loadGlobalConfig().surface)
export function displayRole(display?: string) {
  const pane = process.env.HERDR_PANE_ID
  if (!pane) return
  // Display-only metadata must never prevent shutdown or releasing a lease.
  try { void surface().metadata(pane, display) } catch { /* invalid or inaccessible optional surface config */ }
}
export function crewBadge(ctx: ExtensionContext, raw: unknown) {
  const view = extractRows(raw)
  const pending = view.inbox.filter(item => /^(Pending|Return)\//.test(item.tag)).length
  const alerts = view.inbox.length - pending + Number(!!view.degraded)
  const color = (tone: 'accent' | 'warning' | 'error', text: string) => ctx.ui.theme?.fg?.(tone, text) ?? text
  return [color('accent', '◎ crew'), ...(pending ? [color('warning', `${pending} pending`)] : []),
    ...(alerts ? [color('error', `${alerts} alert`)] : [])].join(' · ')
}
export function crew(pi: ExtensionAPI, connection: () => Connection | undefined) {
  let overlay: AnchorOverlayHandle | undefined
  let current: ExtensionContext | undefined
  let showing = false
  let widget = false
  function update(ctx: ExtensionContext, raw: unknown) {
    current = ctx
    if (!ctx.hasUI) return
    overlay?.updateView(raw)
    if (widget) ctx.ui.setWidget?.('anchor-view', formatViewLines(raw))
    const observer = decode(ViewSummary)(raw).role === 'observer'
    ctx.ui.setStatus('anchor', `${observer ? 'observer · ' : ''}${crewBadge(ctx, raw)}`)
  }
  async function open(ctx: ExtensionContext) {
    const conn = connection()
    check(conn, 'CONNECT_FIRST')
    if (showing) return
    const read = async () => {
      const reply = await invoke(conn, 'view', {}, false)
      check(reply.state === 'read', 'BAD_SNAPSHOT')
      return reply.result
    }
    showing = true
    try {
      const initialView = await read()
      if (!ctx.hasUI || typeof ctx.ui.custom !== 'function') {
        if (ctx.hasUI) ctx.ui.setWidget?.('anchor-view', formatViewLines(initialView))
        return
      }
      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        const closed = () => { if (overlay) { overlay = undefined; done(undefined) } }
        overlay = createAnchorOverlay({ initialView,
          theme: { fg: (c, t) => theme.fg(c as Parameters<typeof theme.fg>[0], t), bold: t => theme.bold(t) },
          requestRender: () => tui.requestRender(), onClose: closed, onRefresh: read,
          async onSelectTrack(trackId) {
            const role = decode(ViewSummary)(initialView).role
            const banner = await navigateStation(trackId, read, surface(), role !== 'firstmate' ? undefined : async expectedGeneration => {
              const reply = await invoke(conn, 'assignment.resume', { trackId, expectedGeneration, basis: 'User selected suspended station in /crew' }, true)
              check(reply.state === 'committed', 'NOT_READY', JSON.stringify(reply))
              check((reply.result as { followUp?: { status: string } }).followUp?.status === 'ready', 'REPAIR_REQUIRED')
            })
            if (!banner) closed()
            return banner
          },
        })
        return overlay
      }, { overlay: true, overlayOptions: { width: '82%', maxHeight: '80%', margin: 1, anchor: 'center' } })
    } finally { showing = false; overlay = undefined }
  }
  pi.registerCommand('crew', { description: 'Anchor Inbox / Now', handler: async (_, ctx) => open(ctx) })
  pi.registerShortcut?.('ctrl+shift+i', { description: 'Anchor Inbox / Now', handler: async ctx => { if (connection()) await open(ctx) } })
  pi.events?.on('pi-cc:footer-right-click', data => {
    if (!current || !data || typeof data !== 'object' || !('keys' in data) || !Array.isArray(data.keys) || !data.keys.includes('anchor')) return
    const ctx = current
    void open(ctx).catch(error => ctx.ui.notify(String(error), 'warning'))
  })
  return { open, update,
    async view(ctx: ExtensionContext, action: string) {
      if (action === 'view' && ctx.hasUI && typeof ctx.ui.custom === 'function') return open(ctx)
      widget = action !== 'view off'
      if (!widget) { if (ctx.hasUI) ctx.ui.setWidget?.('anchor-view', undefined); return }
      const conn = connection()
      check(conn, 'CONNECT_FIRST')
      const reply = await invoke(conn, 'view', {}, false)
      check(reply.state === 'read', 'BAD_SNAPSHOT')
      update(ctx, reply.result)
    },
    clear(ctx?: ExtensionContext) {
      current = undefined; widget = false
      overlay?.handleInput('q')
      if (ctx?.hasUI) { ctx.ui.setStatus('anchor', undefined); ctx.ui.setWidget?.('anchor-view', undefined) }
    },
  }
}
