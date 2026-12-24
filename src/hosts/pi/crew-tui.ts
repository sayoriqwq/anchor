import type { Component } from '@earendil-works/pi-tui'
import type { InboxItem, WorkspaceView } from '@/wire'
import { matchesKey } from '@earendil-works/pi-tui'
import { Array, String } from 'effect'

type CrewBoardTab = 'inbox' | 'now'

export type CrewBoardAction
  = | { readonly _tag: 'Close' }
    | { readonly _tag: 'Refresh' }
    | { readonly _tag: 'SelectInboxItem', readonly item: InboxItem }

export interface CrewBoardState {
  tab: CrewBoardTab
  selectedIndex: number
  view: WorkspaceView
}

export function createCrewBoardState(view: WorkspaceView): CrewBoardState {
  return {
    tab: view.inbox.length > 0
      ? 'inbox'
      : 'now',
    selectedIndex: 0,
    view,
  }
}

export function handleCrewBoardKey(state: CrewBoardState, data: string): CrewBoardAction | undefined {
  if (matchesKey(data, 'escape') || data === 'q')
    return { _tag: 'Close' }

  if (matchesKey(data, 'tab')) {
    state.tab = state.tab === 'inbox'
      ? 'now'
      : 'inbox'
    state.selectedIndex = 0
    return undefined
  }

  if (data === 'r')
    return { _tag: 'Refresh' }

  const listLength = state.tab === 'inbox'
    ? state.view.inbox.length
    : state.view.mates.length

  if (matchesKey(data, 'down') || data === 'j') {
    if (listLength > 0)
      state.selectedIndex = (state.selectedIndex + 1) % listLength
    return undefined
  }

  if (matchesKey(data, 'up') || data === 'k') {
    if (listLength > 0)
      state.selectedIndex = (state.selectedIndex - 1 + listLength) % listLength
    return undefined
  }

  if (matchesKey(data, 'enter') && state.tab === 'inbox') {
    const item = state.view.inbox[state.selectedIndex]
    if (item !== undefined)
      return { _tag: 'SelectInboxItem', item }
  }

  return undefined
}

export function renderCrewBoardLines(state: CrewBoardState, width: number): Array<string> {
  const maxWidth = Math.max(20, width)
  const clip = (line: string) =>
    line.length > maxWidth
      ? `${String.slice(0, maxWidth - 1)(line)}…`
      : line
  const v = state.view
  const fmStatus = v.firstmateLease !== undefined
    ? `Firstmate g${v.firstmateLease.leaseGen} (${v.firstmatePresence?.status ?? 'offline'})`
    : 'Firstmate offline'
  const tabBar = state.tab === 'inbox'
    ? `[Inbox (${v.inbox.length})]  Now (${v.mates.length} mates)`
    : ` Inbox (${v.inbox.length})  [Now (${v.mates.length} mates)]`
  const divider = clip(String.repeat(Math.min(maxWidth, 64))('─'))

  const lines: Array<string> = [
    clip(`Anchor Crew · ${v.workspaceId} · rev ${v.revision} · ${fmStatus}`),
    clip(tabBar),
    divider,
  ]

  if (state.tab === 'inbox') {
    if (v.inbox.length === 0) {
      lines.push(clip('  Inbox clear — nothing waiting on user.'))
    }
    else {
      Array.forEach(v.inbox, (item, idx) => {
        const cursor = idx === state.selectedIndex
          ? '>'
          : ' '
        switch (item._tag) {
          case 'AskWaitingUser':
            lines.push(clip(`${cursor} [Ask] ${item.askId}: ${item.question}`))
            break
          case 'DeliverWaitingUser':
            lines.push(clip(`${cursor} [Deliver] ${item.deliverId} (${item.trackId}): ${item.body}`))
            break
          case 'WakeNeedsRelay':
            lines.push(clip(`${cursor} [NeedsRelay] ${item.wakeId}: ${item.reason}`))
            break
          case 'WakeUnknownCheck':
            lines.push(clip(`${cursor} [UnknownCheck] ${item.wakeId}${item.queueId !== undefined
              ? ` q=${item.queueId}`
              : ''}: ${item.reason}`))
            break
          case 'NoticeUnacked':
            lines.push(clip(`${cursor} [Notice:${item.kind}] ${item.noticeId}: ${item.summary}`))
            break
        }
      })
    }
  }
  else {
    if (v.mates.length === 0) {
      lines.push(clip('  No active Mates in this workspace.'))
    }
    else {
      Array.forEach(v.mates, (m, idx) => {
        const cursor = idx === state.selectedIndex
          ? '>'
          : ' '
        const trackPart = m.activeTrack !== undefined
          ? ` track=${m.activeTrack.trackId}`
          : ' (0-track)'
        const genPart = m.assignment !== undefined
          ? ` g${m.assignment.generation} [${m.assignment.state._tag}]`
          : ' [unassigned]'
        const presPart = m.presence !== undefined
          ? ` ${m.presence.status}`
          : ''
        lines.push(clip(`${cursor} ${m.mate.mateId}${trackPart}${genPart}${presPart} — ${m.mate.mandate}`))
      })
    }
    if (v.waiting.length > 0) {
      lines.push(clip(''), clip(`Waiting (${v.waiting.length}):`))
      for (const w of v.waiting.slice(0, 6))
        lines.push(clip(`  • ${w._tag}`))
    }
  }

  lines.push(divider)
  lines.push(clip('Tab switch · ↑/↓ select · Enter act · r refresh · Esc close'))
  return lines
}

export function createCrewBoardComponent(
  view: WorkspaceView,
  onAction: (action: CrewBoardAction, state: CrewBoardState) => void,
): Component {
  const state = createCrewBoardState(view)
  return {
    render: (width: number) => renderCrewBoardLines(state, width),
    handleInput: (data: string) => {
      const action = handleCrewBoardKey(state, data)
      if (action !== undefined)
        onAction(action, state)
    },
    invalidate: () => {},
  }
}
