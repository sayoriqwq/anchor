// North@3581870 projects/anchor/surface.md#view — interactive zero-model Inbox/Now overlay (Pi & standalone CLI).
import { stripVTControlCharacters } from 'node:util'
import { decode, ViewSummary } from '../wire/schema.js'
import { coverageLines } from '../client/view.js'
import type { HerdrSurface } from './herdr.js'

const parseView = decode(ViewSummary)
type Obj = Record<string, unknown>
const asObj = (x: unknown): Obj | undefined => (x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : undefined)
const str = (x: unknown, fallback = '') => (typeof x === 'string' && x.length > 0 ? x : fallback)

export type OverlayTab = 'inbox' | 'now'
export interface OverlayRow {
  readonly id: string
  readonly trackId?: string
  readonly tag: string
  readonly summary: string
  readonly meta: string
  readonly details: readonly string[]
}
export interface OverlayTheme {
  readonly fg: (color: string, text: string) => string
  readonly bold: (text: string) => string
}
export interface AnchorOverlayOptions {
  readonly initialView: unknown
  readonly title?: string
  readonly theme?: OverlayTheme
  readonly requestRender: () => void
  readonly onClose: () => void
  readonly onRefresh?: () => Promise<unknown>
  readonly onSelectTrack?: (trackId: string) => Promise<string | void> | string | void
}
export interface AnchorOverlayHandle {
  readonly render: (width: number) => string[]
  readonly handleInput: (data: string) => void
  readonly invalidate: () => void
  readonly updateView: (rawView: unknown) => void
  readonly state: () => { tab: OverlayTab; cursor: number; inboxCount: number; nowCount: number }
}

const plainTheme: OverlayTheme = { fg: (_c, t) => t, bold: t => t }

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
function cells(g: string) {
  if (/^[\p{Mark}\p{Control}\p{Default_Ignorable_Code_Point}]+$/u.test(g)) return 0
  return /[\p{Emoji_Presentation}\uFE0F\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u.test(g) ? 2 : 1
}
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clean = stripVTControlCharacters(text).replace(/\s+/g, ' ').replace(/\p{Control}/gu, '')
  let room = width
  const out: string[] = []
  for (const { segment } of segments.segment(clean)) {
    const size = cells(segment)
    if (room < size) {
      if (!room) room += cells(out.pop()!)
      out.push('…'); room--; break
    }
    if (size) out.push(segment)
    room -= size
  }
  return out.join('') + ' '.repeat(room)
}
// Navigation is a user gesture, not approval. Only an exact, suspended managed session can be resumed here.
export async function navigateStation(id: string, read: () => Promise<unknown>, surface: HerdrSurface,
  resume?: (generation: number) => Promise<void>) {
  const lookup = async () => parseView(await read()).now.map(asObj).find(t => t?.trackId === id)
  let t = await lookup()
  const a = asObj(t?.assignment)
  if (!a) return `${id}: no assignment`
  if (a.mode === 'companion') return `${id}: in the bound ${str(a.host)} session run anchor mailbox pull`
  if (a.launchMode !== 'interactive') return `${id}: headless · anchor view --pretty`
  if (!surface.enabled) return `${id}: Herdr disabled · anchor view --pretty`
  if (t?.connection !== 'bound') return `${id}: reconcile the previous terminal before explicit resume`
  if (asObj(t.presence)?.state === 'suspended') {
    if (!resume) return `anchor resume ${id} --expected-gen ${String(a.generation)}`
    await resume(Number(a.generation))
    t = await lookup()
  }
  if (typeof t?.resource === 'string' && await surface.focusStation(`${id} / mate`, t.resource)) return undefined
  return `${id}: no verified tab; check presence and delivery before resuming`
}
export function extractRows(rawView: unknown): { header: string; degraded?: string; inbox: OverlayRow[]; now: OverlayRow[] } {
  const view = parseView(rawView)
  const lease = asObj(view.lease)
  const leasePres = asObj(lease?.presence)
  const leaseInfo = lease
    ? `${str(lease.holder, '?')}@g${String(lease.generation ?? '?')} (${str(leasePres?.state, '?')})`
    : 'none'
  const header = `Anchor · ${view.role} · lease ${leaseInfo}`
  const inbox: OverlayRow[] = []
  for (const item of view.inbox) {
    const e = asObj(item)
    const d = asObj(e?.detail)
    const kind = str(e?.kind, 'Item')
    const level = str(e?.level, 'request')
    if (kind === 'Pending') {
      const q = asObj(d?.question)
      const trackId = str(d?.trackId)
      const opts = Array.isArray(q?.options)
        ? q.options.map(o => { const x = asObj(o); return `  - ${str(x?.choice)} (cost: ${str(x?.cost)})` })
        : []
      inbox.push({
        id: str(d?.pendingId, str(e?.id)),
        ...(trackId && { trackId }),
        tag: `Pending/${level}`,
        summary: `${trackId}: ${str(q?.message)}`,
        meta: str(q?.kind),
        details: [
          `Track: ${trackId} · Pending: ${str(d?.pendingId)}`,
          `Message: ${str(q?.message)}`,
          ...(q?.basis ? [`Basis: ${str(q.basis)}`] : []),
          ...(q?.evidence ? [`Evidence: ${str(q.evidence)}`] : []),
          ...opts,
        ],
      })
    } else if (kind === 'Return') {
      const trackId = str(d?.trackId)
      inbox.push({
        id: str(d?.returnId, str(e?.id)),
        ...(trackId && { trackId }),
        tag: `Return/${level}`,
        summary: `${trackId}: ${str(d?.message)}`,
        meta: str(d?.returnId),
        details: [
          `Track: ${trackId} · Return: ${str(d?.returnId)}`,
          `Summary: ${str(d?.message)}`,
          `Report: ${str(d?.reportEventId)}`,
          ...coverageLines(e?.coverage),
        ],
      })
    } else if (kind === 'Notice') {
      const n = asObj(d?.notice)
      const trackId = str(n?.trackId)
      inbox.push({
        id: str(n?.noticeId, str(e?.id)),
        ...(trackId && { trackId }),
        tag: `Notice/${str(n?.kind, 'info')}`,
        summary: str(n?.summary),
        meta: str(n?.noticeId),
        details: [
          `Notice: ${str(n?.noticeId)} (${str(n?.kind)}) · Context-Only`,
          `Summary: ${str(n?.summary)}`,
          `Evidence: ${str(n?.evidence)}`,
          ...(trackId ? [`Track: ${trackId}`] : []),
        ],
      })
    }
  }
  for (const item of view.deliveries) {
    const d = asObj(item)
    if (!d?.reconcile) continue
    inbox.push({
      id: str(d.batchId),
      tag: 'Reconcile',
      summary: `Batch ${str(d.batchId)} (${str(d.mode)}/${str(d.status)})`,
      meta: 'delivery',
      details: [
        `Unconfirmed delivery batch: ${str(d.batchId)}`,
        `Mode: ${str(d.mode)} · Status: ${str(d.status)}`,
        ...(d.reason ? [`Reason: ${str(d.reason)}`] : []),
      ],
    })
  }
  for (const item of view.cleanup) {
    const c = asObj(item)
    const trackId = str(c?.trackId)
    inbox.push({ id: str(c?.resourceId), trackId, tag: 'Cleanup', summary: `${trackId}: ${str(c?.reason)}`,
      meta: 'retained resource', details: [`Inspect owned resource ${str(c?.resourceId)} before cleanup.`, str(c?.reason)] })
  }
  const statusOrder: Record<string, number> = { active: 0, done: 1, parked: 2 }
  const nowSorted = [...view.now].sort((x, y) => {
    const sx = str(asObj(x)?.status)
    const sy = str(asObj(y)?.status)
    return (statusOrder[sx] ?? 9) - (statusOrder[sy] ?? 9)
  })
  const now: OverlayRow[] = []
  for (const item of nowSorted) {
    const t = asObj(item)
    if (!t) continue
    const trackId = str(t.trackId)
    const a = asObj(t.assignment)
    const p = asObj(t.presence)
    const prog = asObj(asObj(t.progress)?.report)
    const assign = a ? `${str(a.mode)}/${str(a.host)} g${String(a.generation ?? '?')}` : 'unassigned'
    const waiting = Array.isArray(t.waiting) ? t.waiting.length : 0
    const review = Array.isArray(t.review) ? t.review.length : 0
    if (a?.mode === 'managed' && (['unhealthy', 'unknown'].includes(str(p?.state)) || ['degraded', 'rebind-required'].includes(str(t.connection)))) {
      inbox.push({
        id: `anomaly:${trackId}`,
        trackId,
        tag: 'Anomaly/managed',
        summary: `${trackId}: managed Mate ${str(p?.state, str(t.connection))}`,
        meta: assign,
        details: [
          `Managed assignment anomaly on ${trackId}`,
          `Assignment: ${assign} · Connection: ${str(t.connection)} · Presence: ${str(p?.state, '?')}`,
          'Inspect with `anchor view` or resume/handover explicitly.',
        ],
      })
    }
    const outside = coverageLines(prog?.coverage).filter(c => c.startsWith('Outside · '))
    if (outside.length && (asObj(t.progress)?.used !== true || review > 0)) {
      inbox.push({ id: `outside:${trackId}`, trackId, tag: 'Outside', summary: `${trackId}: ${outside[0]}`,
        meta: 'review scope', details: outside })
    }
    now.push({
      id: trackId,
      trackId,
      tag: `${str(t.status)}/${str(t.lifetime)}`,
      summary: `${trackId} — ${str(t.title)}`,
      meta: `${assign} · ${str(p?.state, '?')}`,
      details: [
        `Track: ${trackId} (${str(t.status)} · ${str(t.lifetime)})`,
        `Title: ${str(t.title)}`,
        `Assignment: ${assign} · Connection: ${str(t.connection)} · Presence: ${str(p?.state, '?')}`,
        `Waiting: ${waiting} · Review: ${review}${t.awaitingConfirmation ? ' · awaiting companion confirmation' : ''}`,
        ...(prog?.message ? [`Latest report: ${str(prog.message)}`] : []),
        ...coverageLines(prog?.coverage),
        ...(prog?.next ? [`Next: ${str(prog.next)}`] : []),
      ],
    })
  }
  const inboxOrder = (tag: string) => (tag.startsWith('Pending') || tag.startsWith('Return') ? 0 : 1)
  inbox.sort((a, b) => inboxOrder(a.tag) - inboxOrder(b.tag))
  return { header, ...(view.degraded && { degraded: view.degraded }), inbox, now }
}

export function createAnchorOverlay(options: AnchorOverlayOptions): AnchorOverlayHandle {
  const theme = options.theme ?? plainTheme
  let model = extractRows(options.initialView)
  let tab: OverlayTab = model.inbox.length > 0 ? 'inbox' : 'now'
  let cursor = 0
  let banner = ''
  let navigating = false
  const rows = () => (tab === 'inbox' ? model.inbox : model.now)
  const clamp = () => {
    const len = rows().length
    cursor = len === 0 ? 0 : Math.max(0, Math.min(cursor, len - 1))
  }
  function updateView(rawView: unknown) {
    model = extractRows(rawView)
    clamp()
    options.requestRender()
  }
  function triggerRefresh() {
    if (!options.onRefresh) return
    banner = 'Refreshing...'
    options.requestRender()
    void options.onRefresh().then(
      fresh => { banner = ''; updateView(fresh) },
      err => { banner = `Refresh failed: ${String(err)}`; options.requestRender() },
    )
  }
  function handleInput(data: string) {
    if (data === 'q' || data === '\x1b' || data === '\x03') { options.onClose(); return }
    if (data === '\t' || data === '\x1b[C' || data === '\x1b[D' || data === 'h' || data === 'l') {
      tab = tab === 'inbox' ? 'now' : 'inbox'
      cursor = 0
      banner = ''
      options.requestRender()
      return
    }
    if (data === '\x1b[A' || data === 'k') {
      if (cursor > 0) cursor--
      options.requestRender()
      return
    }
    if (data === '\x1b[B' || data === 'j') {
      if (cursor < rows().length - 1) cursor++
      options.requestRender()
      return
    }
    if (data === 'r') { triggerRefresh(); return }
    if (data === '\r' || data === '\n' || data === '\x1b[13u') {
      const selected = rows()[cursor]
      if (!selected?.trackId || !options.onSelectTrack || navigating) return
      navigating = true
      void Promise.resolve(options.onSelectTrack(selected.trackId)).then(
        msg => { if (msg) { banner = msg; options.requestRender() } },
        err => { banner = String(err); options.requestRender() },
      ).finally(() => { navigating = false })
    }
  }
  function render(width: number): string[] {
    if (width < 4) return [fit('…', width)]
    const inner = width - 4
    const rule = '─'.repeat(inner + 2)
    const box = (text: string) => `│ ${fit(text, inner)} │`
    const inboxTab = `[Inbox (${model.inbox.length})]`
    const nowTab = `[Now (${model.now.length})]`
    const tabBar = tab === 'inbox'
      ? `${theme.bold(inboxTab)}  ${theme.fg('muted', nowTab)}`
      : `${theme.fg('muted', inboxTab)}  ${theme.bold(nowTab)}`
    const list = rows()
    const lines: string[] = [
      `┌${rule}┐`,
      `│ ${theme.bold(fit(options.title ?? model.header, inner))} │`,
      ...(model.degraded ? [box(`DEGRADED: ${model.degraded}`)] : []),
      inner < stripVTControlCharacters(tabBar).length ? box(tabBar) : `│ ${tabBar}${' '.repeat(inner - stripVTControlCharacters(tabBar).length)} │`,
      `├${rule}┤`,
    ]
    if (!list.length) {
      lines.push(box(tab === 'inbox' ? '(Inbox clear — nothing waiting on you)' : '(No active tracks)'))
    } else {
      const maxVisible = 10
      const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), list.length - maxVisible))
      const slice = list.slice(start, start + maxVisible)
      slice.forEach((row, idx) => {
        const active = start + idx === cursor
        const prefix = active ? '▸ ' : '  '
        const text = `${prefix}[${row.tag}] ${row.summary}  (${row.meta})`
        lines.push(`│ ${active ? theme.bold(fit(text, inner)) : fit(text, inner)} │`)
      })
    }
    lines.push(`├${rule}┤`)
    const selected = list[cursor]
    if (selected) {
      for (const d of selected.details.slice(0, 6)) lines.push(box(d))
    } else {
      lines.push(box('Select an item to inspect details.'))
    }
    lines.push(`├${rule}┤`)
    const footer = banner || `Tab: switch  ↑/↓: select  ${options.onSelectTrack ? 'Enter: focus  ' : ''}r: refresh  Esc/q: close`
    lines.push(box(footer))
    lines.push(`└${rule}┘`)
    return lines
  }
  return {
    render,
    handleInput,
    invalidate: () => {},
    updateView,
    state: () => ({ tab, cursor, inboxCount: model.inbox.length, nowCount: model.now.length }),
  }
}

export function runStandaloneOverlay(options: {
  readonly initialView: unknown
  readonly title?: string
  readonly onRefresh: () => Promise<unknown>
  readonly onSelectTrack?: (trackId: string) => Promise<string | void>
}): Promise<void> {
  return new Promise(resolve => {
    const out = process.stdout
    const inp = process.stdin
    let finished = false
    const cleanup = () => {
      if (finished) return
      finished = true
      inp.off('data', onData)
      if (inp.isTTY) inp.setRawMode(false)
      inp.pause()
      out.write('\x1b[?25h\x1b[0m\n')
      resolve()
    }
    const overlay = createAnchorOverlay({
      initialView: options.initialView,
      ...(options.title && { title: options.title }),
      onRefresh: options.onRefresh,
      ...(options.onSelectTrack && { onSelectTrack: options.onSelectTrack }),
      onClose: cleanup,
      requestRender: draw,
    })
    function draw() {
      if (finished) return
      const width = Math.min(110, Math.max(1, out.columns || 88))
      out.write('\x1b[2J\x1b[H' + overlay.render(width).join('\n') + '\n')
    }
    const onData = (buf: Buffer) => overlay.handleInput(buf.toString('utf8'))
    out.write('\x1b[?25l')
    if (inp.isTTY) inp.setRawMode(true)
    inp.resume()
    inp.on('data', onData)
    draw()
  })
}
