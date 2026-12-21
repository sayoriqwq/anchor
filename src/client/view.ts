// North@3581870 projects/anchor/surface.md#view — read-only Inbox/Now projection formatting, zero side effects.
import { decode, ViewSummary } from '../wire/schema.js'

const parseView = decode(ViewSummary)
type Obj = Record<string, unknown>
const asObj = (x: unknown): Obj | undefined => (x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : undefined)
const str = (x: unknown, fallback = '?') => (typeof x === 'string' && x.length > 0 ? x : fallback)

export function coverageLines(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map(asObj).sort((a,b) => Number(b?.scope === 'Outside') - Number(a?.scope === 'Outside'))
    .map(c => `${str(c?.scope)} · ${c?.done ? 'done' : 'open'} · ${str(c?.subject)}`) : []
}
export function formatViewLines(raw: unknown): string[] {
  const view = parseView(raw)
  const lines: string[] = []
  const lease = asObj(view.lease)
  const leasePresence = asObj(lease?.presence)
  const leaseTag = lease
    ? `${str(lease.holder)}@g${String(lease.generation ?? '?')} (${str(leasePresence?.state)}${lease.reconnectRequired ? ', reconnect' : ''})`
    : 'none'
  lines.push(`Anchor · ${view.role} · lease ${leaseTag} · Inbox ${view.inbox.length} · Now ${view.now.length}`)
  if (view.degraded) lines.push(`DEGRADED: ${view.degraded}`)
  lines.push('')
  lines.push(`Inbox (${view.inbox.length}):`)
  if (!view.inbox.length) {
    lines.push('  (clear)')
  } else {
    for (const entry of view.inbox) {
      const e = asObj(entry)
      const detail = asObj(e?.detail)
      const kind = str(e?.kind)
      const level = str(e?.level)
      if (kind === 'Pending') {
        const q = asObj(detail?.question)
        lines.push(`  [${level}] Pending ${str(detail?.trackId)} (${str(detail?.pendingId)}): ${str(q?.message)}`)
      } else if (kind === 'Return') {
        lines.push(`  [${level}] Return ${str(detail?.trackId)} (${str(detail?.returnId)}): ${str(detail?.message)}`)
        lines.push(...coverageLines(e?.coverage).map(c => `    ${c}`))
      } else if (kind === 'Notice') {
        const n = asObj(detail?.notice)
        lines.push(`  [${level}] Notice ${str(n?.kind)} (${str(n?.noticeId)}): ${str(n?.summary)} · ${str(n?.evidence)}`)
      }
    }
  }
  lines.push('')
  lines.push(`Now (${view.now.length}):`)
  if (!view.now.length) {
    lines.push('  (no active tracks)')
  } else {
    for (const entry of view.now) {
      const t = asObj(entry)
      if (!t) continue
      const a = asObj(t.assignment)
      const p = asObj(t.presence)
      const prog = asObj(asObj(t.progress)?.report)
      const waiting = Array.isArray(t.waiting) ? t.waiting.length : 0
      const review = Array.isArray(t.review) ? t.review.length : 0
      const assign = a ? `${str(a.mode)}/${str(a.host)} g${String(a.generation ?? '?')}` : 'unassigned'
      const extras = [
        waiting ? `waiting ${waiting}` : '',
        review ? `review ${review}` : '',
        t.awaitingConfirmation ? 'awaiting-confirm' : '',
      ].filter(Boolean).join(', ')
      lines.push(`  [${str(t.status)}/${str(t.lifetime)}] ${str(t.trackId)} — ${str(t.title)} · ${assign} · ${str(p?.state)} · ${str(t.connection)}${extras ? ` · ${extras}` : ''}`)
      lines.push(...coverageLines(prog?.coverage).map(c => `    ${c}`))
      if (prog?.message) lines.push(`    latest: ${str(prog.message)}${prog.next ? ` → ${str(prog.next)}` : ''}`)
    }
  }
  if (view.deliveries.length) {
    lines.push('')
    lines.push(`Deliveries (${view.deliveries.length}):`)
    for (const entry of view.deliveries) {
      const d = asObj(entry)
      if (!d) continue
      lines.push(`  ${str(d.batchId)} · ${str(d.mode)} · ${str(d.status)}${d.reconcile ? ' [reconcile]' : ''}${d.reason ? ` · ${str(d.reason)}` : ''}`)
    }
  }
  if (view.cleanup.length) {
    lines.push('')
    lines.push(`Cleanup (${view.cleanup.length}):`)
    for (const entry of view.cleanup) {
      const c = asObj(entry)
      if (!c) continue
      lines.push(`  ${str(c.trackId)} · ${str(c.resourceId)} · ${str(c.reason)}`)
    }
  }
  return lines
}
