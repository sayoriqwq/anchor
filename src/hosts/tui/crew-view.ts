import type { Component } from '@earendil-works/pi-tui'
import type { InboxItem, MateId, WorkspaceMateView, WorkspaceView } from '@/wire'
import {
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { Array, Option, String as Str } from 'effect'

type CrewBoardTab = 'inbox' | 'now'

export type CrewBoardAction
  = | { readonly _tag: 'Close' }
    | { readonly _tag: 'Refresh' }
    | { readonly _tag: 'SelectInboxItem', readonly item: InboxItem }
    | { readonly _tag: 'FocusMate', readonly mateId: MateId }
    | { readonly _tag: 'FocusFirstmate' }
    | { readonly _tag: 'QuickWake', readonly mateId: MateId }

export type CrewThemeColor = 'accent' | 'muted' | 'success' | 'warning' | 'error' | 'border'

export interface CrewBoardTheme {
  readonly fg: (color: CrewThemeColor, text: string) => string
  readonly bold: (text: string) => string
}

export const plainCrewTheme: CrewBoardTheme = {
  fg: (_c, text) => text,
  bold: text => text,
}

export const ansiCrewTheme: CrewBoardTheme = {
  fg: (color, text) => {
    switch (color) {
      case 'accent':
        return `\x1B[38;2;137;180;250m${text}\x1B[0m`
      case 'muted':
        return `\x1B[38;2;147;153;178m${text}\x1B[0m`
      case 'success':
        return `\x1B[38;2;166;227;161m${text}\x1B[0m`
      case 'warning':
        return `\x1B[38;2;249;226;175m${text}\x1B[0m`
      case 'error':
        return `\x1B[38;2;243;139;168m${text}\x1B[0m`
      case 'border':
        return `\x1B[38;2;108;112;134m${text}\x1B[0m`
    }
  },
  bold: text => `\x1B[1m${text}\x1B[0m`,
}

const LINE_START_FORBIDDEN = new Set([
  '。',
  '，',
  '、',
  '；',
  '：',
  '！',
  '？',
  '）',
  '】',
  '」',
  '』',
  '》',
  '”',
  '’',
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  ')',
  ']',
])

const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function splitGraphemes(text: string): Array<string> {
  const out: Array<string> = []
  for (const seg of GRAPHEME_SEGMENTER.segment(text))
    out.push(seg.segment)
  return out
}

function cleanSingleLine(raw: string): string {
  return Str.trim(Str.replace(/\s+/gu, ' ')(stripTerminalSequences(raw)))
}

function padToWidth(text: string, width: number): string {
  if (width <= 0)
    return ''
  const fitted = truncateToWidth(text, width, '…')
  const missing = Math.max(0, width - visibleWidth(fitted))
  return missing > 0
    ? `${fitted}${Str.repeat(missing)(' ')}`
    : fitted
}

export function wrapChineseKinsoku(raw: string, maxWidth: number): ReadonlyArray<string> {
  const limit = Math.max(8, maxWidth)
  const cleaned = cleanSingleLine(raw)
  if (cleaned.length === 0)
    return ['']
  const queue = [
    ...wrapTextWithAnsi(cleaned, limit),
  ]
  const fixed: Array<string> = []

  while (queue.length > 0) {
    let line = queue.shift()!
    while (fixed.length > 0) {
      const graphemes = splitGraphemes(line)
      const first = graphemes[0]
      if (first === undefined || !LINE_START_FORBIDDEN.has(first))
        break
      let leadCount = 0
      while (leadCount < graphemes.length && LINE_START_FORBIDDEN.has(graphemes[leadCount]!))
        leadCount += 1
      const leadingPunct = Array.join(Array.take(graphemes, leadCount), '')
      const remainder = Str.trimStart(Array.join(Array.drop(graphemes, leadCount), ''))
      const prev = fixed[fixed.length - 1]!

      if (visibleWidth(`${prev}${leadingPunct}`) <= limit) {
        fixed[fixed.length - 1] = `${prev}${leadingPunct}`
        line = remainder
        if (line.length === 0)
          break
        continue
      }

      const prevGraphemes = splitGraphemes(prev)
      let cutIdx = prevGraphemes.length - 1
      while (cutIdx > 0 && LINE_START_FORBIDDEN.has(prevGraphemes[cutIdx]!))
        cutIdx -= 1
      if (cutIdx > 0 && !LINE_START_FORBIDDEN.has(prevGraphemes[cutIdx]!)) {
        const moved = Array.join(Array.drop(prevGraphemes, cutIdx), '')
        fixed[fixed.length - 1] = Array.join(Array.take(prevGraphemes, cutIdx), '')
        const combined = `${moved}${line}`
        if (visibleWidth(combined) <= limit) {
          line = combined
        }
        else {
          const rewrapped = wrapTextWithAnsi(combined, limit)
          line = rewrapped[0] ?? combined
          for (let i = rewrapped.length - 1; i >= 1; i--)
            queue.unshift(rewrapped[i]!)
        }
        break
      }
      break
    }
    if (line.length > 0) {
      fixed.push(visibleWidth(line) <= limit
        ? line
        : truncateToWidth(line, limit, '…'))
    }
  }
  return fixed.length > 0
    ? fixed
    : ['']
}

interface CrewBoardRow {
  readonly id: string
  readonly tag: string
  readonly tagColor: CrewThemeColor
  readonly summary: string
  readonly meta: string
  readonly details: ReadonlyArray<string>
  readonly inboxItem?: InboxItem | undefined
  readonly mateId?: MateId | undefined
  readonly isFirstmate?: boolean | undefined
}

interface CrewBoardModel {
  readonly header: string
  readonly inbox: ReadonlyArray<CrewBoardRow>
  readonly now: ReadonlyArray<CrewBoardRow>
}

function presenceLabel(status: string | undefined): string {
  switch (status) {
    case 'online':
      return '在线'
    case 'busy':
      return '忙碌'
    case 'stale':
      return '失联'
    default:
      return '离线'
  }
}

function buildInboxRow(item: InboxItem, view: WorkspaceView): CrewBoardRow {
  switch (item._tag) {
    case 'AskWaitingUser': {
      const fullAsk = Array.findFirst(view.asks, a => a.askId === item.askId)
      const details: Array<string> = [
        `问题：${item.question}`,
      ]
      if (Option.isSome(fullAsk)) {
        const a = fullAsk.value
        const askerLabel = a.asker._tag === 'Firstmate'
          ? 'Firstmate'
          : `Mate ${a.asker.mateId}`
        details.push(
          `发起方：${askerLabel}${a.trackId !== undefined
            ? ` · Track ${a.trackId}`
            : '（无 Track）'} · v${a.version}`,
        )
        for (const opt of a.options)
          details.push(`选项 [${opt.id}] ${opt.label} — 代价：${opt.tradeoff}`)
      }
      details.push('回车直接选选项或输入答复（Esc 取消）')
      return {
        id: `ask:${item.askId}`,
        tag: '待答',
        tagColor: 'accent',
        summary: item.question,
        meta: item.askId,
        details,
        inboxItem: item,
      }
    }

    case 'DeliverWaitingUser': {
      const fullDeliver = Array.findFirst(view.delivers, d => d.deliverId === item.deliverId)
      const details: Array<string> = [
        `交卷内容：${item.body}`,
      ]
      if (Option.isSome(fullDeliver)) {
        const d = fullDeliver.value
        details.push(`负责 Mate：${d.mateId} · Track：${d.trackId} · 对象：${d.to}${d.reworkOf !== undefined
          ? ` · 返工自 ${d.reworkOf}`
          : ''}`)
        if (d.evidence.length > 0)
          details.push(`证据：${Array.join(d.evidence, '；')}`)
        if (d.assumptions.length > 0)
          details.push(`待确认假设（验收时可晋升重决定）：${Array.join(d.assumptions, '；')}`)
      }
      details.push('回车处理：验收（可晋升假设）/ 要求补证 / 退回返工')
      return {
        id: `deliver:${item.deliverId}`,
        tag: '待验',
        tagColor: 'success',
        summary: item.body,
        meta: `${item.deliverId} · ${item.trackId}`,
        details,
        inboxItem: item,
      }
    }

    case 'WakeNeedsRelay': {
      const details = [
        `需手工接力：${item.reason}`,
        `Wake ID：${item.wakeId}`,
        '请将原文转发给外部伴生宿主后，回车确认已接力',
      ]
      return {
        id: `relay:${item.wakeId}`,
        tag: '接力',
        tagColor: 'warning',
        summary: item.reason,
        meta: item.wakeId,
        details,
        inboxItem: item,
      }
    }

    case 'WakeUnknownCheck': {
      const details = [
        `待核对投递：${item.reason}`,
        `Wake ID：${item.wakeId}${item.queueId !== undefined
          ? ` · queueId=${item.queueId}`
          : ''}`,
        '请先去目标宿主核实是否已入队，禁止盲目重发；确认后回车消单',
      ]
      return {
        id: `unknown:${item.wakeId}`,
        tag: '核对',
        tagColor: 'error',
        summary: item.reason,
        meta: item.queueId !== undefined
          ? `${item.wakeId} · q=${item.queueId}`
          : item.wakeId,
        details,
        inboxItem: item,
      }
    }

    case 'NoticeUnacked': {
      const fullNotice = Array.findFirst(view.notices, n => n.noticeId === item.noticeId)
      const details: Array<string> = [
        `通知 [${item.kind}]：${item.summary}`,
      ]
      if (Option.isSome(fullNotice))
        details.push(`依据：${fullNotice.value.evidence}`)
      details.push('回车确认已知悉')
      return {
        id: `notice:${item.noticeId}`,
        tag: '通知',
        tagColor: 'warning',
        summary: item.summary,
        meta: `${item.kind} · ${item.noticeId}`,
        details,
        inboxItem: item,
      }
    }
  }
}

function buildMateNowRow(m: WorkspaceMateView, view: WorkspaceView): CrewBoardRow {
  const track = m.activeTrack
  const summary = track !== undefined
    ? `${m.mate.mateId} · ${track.title}`
    : `${m.mate.mateId} · ${m.mate.mandate}`
  const hostTag = m.assignment !== undefined
    ? `g${m.assignment.generation} ${m.assignment.state._tag}`
    : '未派工'
  const pres = presenceLabel(m.presence?.status)
  const details: Array<string> = [
    `职责：${m.mate.mandate}（${m.mate.standing ? '常驻 Mate' : '一次性 Mate'} · ${hostTag} · ${pres}）`,
  ]
  if (m.mate.continuity !== undefined) {
    const refs = m.mate.continuity.refs.length > 0
      ? ` [${Array.join(m.mate.continuity.refs, ', ')}]`
      : ''
    details.push(`延续记忆：${m.mate.continuity.summary}${refs}`)
  }
  if (track !== undefined) {
    details.push(`活跃 Track：${track.trackId} — ${track.summary ?? '尚无一句话现况'}`)
    const openDelivers = Array.filter(view.delivers, d => d.trackId === track.trackId && d.state._tag === 'Open')
    for (const d of openDelivers) {
      if (d.state._tag === 'Open')
        details.push(`进行中交卷 ${d.deliverId}（to=${d.to}, 轮到=${d.state.currentTurn}）：${d.body}`)
    }
    const reworks = Array.filter(view.reworkObligations, r => r.trackId === track.trackId)
    for (const r of reworks) {
      if (r.state._tag === 'Rejected')
        details.push(`待返工 ${r.deliverId}：${r.state.reason}`)
    }
  }
  else {
    details.push('当前无活跃 Track（0-Track 常驻协作中）')
  }
  const mateFollowups = Array.filter(
    view.followups,
    f => f.owner._tag === 'Mate' && f.owner.mateId === m.mate.mateId && f.status !== 'resolved',
  )
  for (const f of mateFollowups)
    details.push(`待接续 [${f.status}] ${f.followupId}：${f.summary}`)
  if (m.wakes.length > 0)
    details.push(`在途唤醒：${m.wakes.length} 条（${Array.join(Array.map(m.wakes, w => `${w.wakeId}:${w.status._tag}`), ', ')}）`)

  return {
    id: `mate:${m.mate.mateId}`,
    tag: m.mate.standing ? '常驻' : '任务',
    tagColor: track !== undefined
      ? 'accent'
      : 'muted',
    summary,
    meta: `${hostTag} · ${pres}`,
    details,
    mateId: m.mate.mateId,
  }
}

function extractCrewBoardModel(view: WorkspaceView): CrewBoardModel {
  const fmStatus = view.firstmateLease !== undefined
    ? `Firstmate g${view.firstmateLease.leaseGen} (${presenceLabel(view.firstmatePresence?.status)})`
    : 'Firstmate 离线'
  const header = `Anchor Crew · ${view.workspaceId} · rev ${view.revision} · ${fmStatus}`
  const inbox = Array.map(view.inbox, item => buildInboxRow(item, view))

  const now: Array<CrewBoardRow> = []
  const fmTracklessAsks = Array.filter(
    view.asks,
    a => a.state._tag === 'Open' && a.trackId === undefined && a.asker._tag === 'Firstmate',
  )
  const fmTracklessFollowups = Array.filter(
    view.followups,
    f => f.owner._tag === 'Firstmate' && f.trackId === undefined && f.status !== 'resolved',
  )
  if (fmTracklessAsks.length > 0 || fmTracklessFollowups.length > 0 || view.firstmateLease !== undefined) {
    const fmDetails: Array<string> = [
      `在岗状态：${fmStatus}`,
    ]
    for (const a of fmTracklessAsks)
      fmDetails.push(`待答 Ask ${a.askId}：${a.question}`)
    for (const f of fmTracklessFollowups)
      fmDetails.push(`待接续 [${f.status}] ${f.followupId}：${f.summary}`)
    if (view.waiting.length > 0)
      fmDetails.push(`工作区等待中：${view.waiting.length} 项`)
    now.push({
      id: 'station:firstmate',
      tag: '大副',
      tagColor: 'success',
      summary: `Firstmate（无 Track 事项 ${fmTracklessAsks.length + fmTracklessFollowups.length}）`,
      meta: presenceLabel(view.firstmatePresence?.status),
      details: fmDetails,
      isFirstmate: true,
    })
  }

  for (const m of view.mates)
    now.push(buildMateNowRow(m, view))

  return { header, inbox, now }
}

export interface CrewBoardState {
  tab: CrewBoardTab
  selectedIndex: number
  detailOffset: number
  view: WorkspaceView
  model: CrewBoardModel
  banner: string
}

export function createCrewBoardState(view: WorkspaceView): CrewBoardState {
  const model = extractCrewBoardModel(view)
  return {
    tab: model.inbox.length > 0
      ? 'inbox'
      : 'now',
    selectedIndex: 0,
    detailOffset: 0,
    view,
    model,
    banner: '',
  }
}

function updateCrewBoardView(state: CrewBoardState, view: WorkspaceView): void {
  state.view = view
  state.model = extractCrewBoardModel(view)
  const list = state.tab === 'inbox'
    ? state.model.inbox
    : state.model.now
  const clamped = list.length === 0
    ? 0
    : Math.max(0, Math.min(state.selectedIndex, list.length - 1))
  if (clamped !== state.selectedIndex) {
    state.selectedIndex = clamped
    state.detailOffset = 0
  }
}

export function handleCrewBoardKey(state: CrewBoardState, data: string): CrewBoardAction | undefined {
  if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c') || data === 'q')
    return { _tag: 'Close' }

  if (
    matchesKey(data, 'tab')
    || matchesKey(data, 'left')
    || matchesKey(data, 'right')
    || data === 'h'
    || data === 'l'
  ) {
    state.tab = state.tab === 'inbox'
      ? 'now'
      : 'inbox'
    state.selectedIndex = 0
    state.detailOffset = 0
    state.banner = ''
    return undefined
  }

  if (data === 'r')
    return { _tag: 'Refresh' }

  if (matchesKey(data, 'pageDown') || data === ']' || data === 'J') {
    state.detailOffset += 3
    return undefined
  }

  if (matchesKey(data, 'pageUp') || data === '[' || data === 'K') {
    state.detailOffset = Math.max(0, state.detailOffset - 3)
    return undefined
  }

  const rows = state.tab === 'inbox'
    ? state.model.inbox
    : state.model.now

  if (matchesKey(data, 'down') || data === 'j') {
    if (rows.length > 0) {
      state.selectedIndex = (state.selectedIndex + 1) % rows.length
      state.detailOffset = 0
    }
    return undefined
  }

  if (matchesKey(data, 'up') || data === 'k') {
    if (rows.length > 0) {
      state.selectedIndex = (state.selectedIndex - 1 + rows.length) % rows.length
      state.detailOffset = 0
    }
    return undefined
  }

  if (matchesKey(data, 'enter')) {
    const selected = rows[state.selectedIndex]
    if (selected === undefined)
      return undefined
    if (state.tab === 'inbox' && selected.inboxItem !== undefined)
      return { _tag: 'SelectInboxItem', item: selected.inboxItem }
    if (state.tab === 'now') {
      if (selected.isFirstmate === true)
        return { _tag: 'FocusFirstmate' }
      if (selected.mateId !== undefined)
        return { _tag: 'FocusMate', mateId: selected.mateId }
    }
  }

  if (data === 'w' && state.tab === 'now') {
    const selected = rows[state.selectedIndex]
    if (selected?.mateId !== undefined)
      return { _tag: 'QuickWake', mateId: selected.mateId }
  }

  return undefined
}

const MAX_DETAIL_LINES = 8

export function renderCrewBoardLines(
  state: CrewBoardState,
  width: number,
  theme: CrewBoardTheme = ansiCrewTheme,
): Array<string> {
  if (width < 12) {
    return [
      padToWidth('…', Math.max(1, width)),
    ]
  }

  const inner = Math.max(8, width - 4)
  const rule = Str.repeat(inner + 2)('─')
  const border = (s: string) => theme.fg('border', s)
  const box = (text: string) => `${border('│')} ${padToWidth(text, inner)} ${border('│')}`

  const { model } = state
  const inboxLabel = `[待处理 Inbox (${model.inbox.length})]`
  const nowLabel = `[现况 Now (${model.now.length})]`
  const tabBar = state.tab === 'inbox'
    ? `${theme.bold(theme.fg('accent', inboxLabel))}  ${theme.fg('muted', nowLabel)}`
    : `${theme.fg('muted', inboxLabel)}  ${theme.bold(theme.fg('accent', nowLabel))}`

  const lines: Array<string> = [
    border(`┌${rule}┐`),
    box(theme.bold(model.header)),
    box(tabBar),
    border(`├${rule}┤`),
  ]

  const rows = state.tab === 'inbox'
    ? model.inbox
    : model.now

  if (rows.length === 0) {
    lines.push(
      box(
        theme.fg(
          'muted',
          state.tab === 'inbox'
            ? '  收件箱已清空 — 暂无需要你拍板或验收的事项。'
            : '  当前工作区尚无活跃 Mate。',
        ),
      ),
    )
  }
  else {
    const maxVisible = 10
    const start = Math.max(0, Math.min(state.selectedIndex - Math.floor(maxVisible / 2), rows.length - maxVisible))
    const slice = Array.take(Array.drop(rows, start), maxVisible)
    Array.forEach(slice, (row, idx) => {
      const active = start + idx === state.selectedIndex
      const cursor = active
        ? theme.fg('accent', '▸')
        : ' '
      const tag = theme.fg(row.tagColor, `[${row.tag}]`)
      const meta = theme.fg('muted', `(${row.meta})`)
      const content = `${cursor} ${tag} ${cleanSingleLine(row.summary)}  ${meta}`
      lines.push(box(active
        ? theme.bold(content)
        : content))
    })
  }

  lines.push(border(`├${rule}┤`))
  const selected = rows[state.selectedIndex]
  if (selected !== undefined) {
    const allDetailLines = Array.flatMap(selected.details, d => wrapChineseKinsoku(d, inner))
    if (allDetailLines.length <= MAX_DETAIL_LINES) {
      state.detailOffset = 0
      for (const line of allDetailLines)
        lines.push(box(line))
    }
    else {
      const bodyBudget = MAX_DETAIL_LINES - 1
      const maxOffset = Math.max(0, allDetailLines.length - bodyBudget)
      const offset = Math.max(0, Math.min(state.detailOffset, maxOffset))
      state.detailOffset = offset
      const visible = Array.take(Array.drop(allDetailLines, offset), bodyBudget)
      for (const line of visible)
        lines.push(box(line))
      const endLine = offset + visible.length
      lines.push(
        box(
          theme.fg(
            'muted',
            `详情 ${offset + 1}-${endLine}/${allDetailLines.length} 行（[ / ] 或 PgUp / PgDn 滚动）`,
          ),
        ),
      )
    }
  }
  else {
    lines.push(box(theme.fg('muted', '选择条目查看完整上下文。')))
  }

  lines.push(border(`├${rule}┤`))
  const footer = state.banner.length > 0
    ? theme.fg('warning', state.banner)
    : theme.fg(
        'muted',
        state.tab === 'inbox'
          ? 'Tab 切页 · ↑/↓ 选择 · [/] 滚详情 · Enter 审批 · r 刷新 · Esc 退出'
          : 'Tab 切页 · ↑/↓ 选择 · [/] 滚详情 · Enter 跳窗格 · w 唤醒 · r 刷新 · Esc 退出',
      )
  lines.push(box(footer))
  lines.push(border(`└${rule}┘`))
  return lines
}

export function createCrewBoardComponent(
  view: WorkspaceView,
  onAction: (action: CrewBoardAction, state: CrewBoardState) => void,
  theme: CrewBoardTheme = ansiCrewTheme,
): Component & {
  readonly state: CrewBoardState
  readonly updateView: (next: WorkspaceView) => void
  readonly setBanner: (message: string) => void
} {
  const state = createCrewBoardState(view)
  return {
    state,
    updateView: (next: WorkspaceView) => {
      updateCrewBoardView(state, next)
    },
    setBanner: (message: string) => {
      state.banner = message
    },
    render: (width: number) => renderCrewBoardLines(state, width, theme),
    handleInput: (data: string) => {
      const action = handleCrewBoardKey(state, data)
      if (action !== undefined)
        onAction(action, state)
    },
    invalidate: () => {},
  }
}
