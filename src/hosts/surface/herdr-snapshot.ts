import type { FocusStationTarget } from './terminal'
import type { WorkspaceId } from '@/wire'
import { Array, Option, Predicate, Schema, String } from 'effect'

const optNullableString = Schema.String.pipe(Schema.NullOr, Schema.optional)

const HerdrWorkspaceRow = Schema.Struct({
  workspace_id: Schema.String,
  label: Schema.String,
})

const HerdrPaneRow = Schema.Struct({
  workspace_id: Schema.String,
  tab_id: Schema.String,
  pane_id: Schema.String,
  terminal_id: Schema.optional(Schema.String),
  cwd: optNullableString,
  foreground_cwd: optNullableString,
  agent: optNullableString,
  display_agent: optNullableString,
})

const HerdrAgentRow = Schema.Struct({
  workspace_id: Schema.String,
  tab_id: Schema.String,
  pane_id: Schema.String,
  name: optNullableString,
  agent: optNullableString,
  display_agent: optNullableString,
  agent_status: optNullableString,
  launch_pending: Schema.optional(Schema.Boolean),
})

const HerdrSnapshotPayload = Schema.Struct({
  focused_pane_id: optNullableString,
  workspaces: Schema.Array(HerdrWorkspaceRow),
  panes: Schema.Array(HerdrPaneRow),
  agents: Schema.Array(HerdrAgentRow),
})

const HerdrSnapshotEnvelopeJson = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(
      Schema.Struct({
        snapshot: Schema.optional(HerdrSnapshotPayload),
      }),
    ),
    snapshot: Schema.optional(HerdrSnapshotPayload),
  }),
)

const decodeHerdrSnapshot = Schema.decodeUnknownOption(HerdrSnapshotEnvelopeJson)

const HerdrPluginContextPayload = Schema.Struct({
  focused_pane_id: optNullableString,
  focused_pane_cwd: optNullableString,
  workspace_cwd: optNullableString,
})

const HerdrPluginContextJson = Schema.fromJsonString(HerdrPluginContextPayload)
const decodeHerdrPluginContext = Schema.decodeUnknownOption(HerdrPluginContextJson)

const HerdrIdEnvelopeJson = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(
      Schema.Struct({
        workspace: Schema.optional(Schema.Struct({ workspace_id: Schema.String })),
        tab: Schema.optional(Schema.Struct({ tab_id: Schema.String })),
        root_pane: Schema.optional(Schema.Struct({ pane_id: Schema.String })),
        pane: Schema.optional(Schema.Struct({ pane_id: Schema.String })),
      }),
    ),
  }),
)

export const decodeHerdrIdEnvelope = Schema.decodeUnknownOption(HerdrIdEnvelopeJson)

const HerdrProcessInfoPayload = Schema.Struct({
  shell_pid: Schema.Finite,
  foreground_process_group_id: Schema.Finite,
  foreground_processes: Schema.Struct({
    pid: Schema.Finite,
  }).pipe(Schema.Array, Schema.optional),
})

const HerdrProcessInfoEnvelopeJson = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(
      Schema.Struct({
        process_info: Schema.optional(HerdrProcessInfoPayload),
      }),
    ),
  }),
)

export const decodeHerdrProcessInfo = Schema.decodeUnknownOption(HerdrProcessInfoEnvelopeJson)

type HerdrProcessInfo = typeof HerdrProcessInfoPayload.Type

export type HerdrSnapshot = typeof HerdrSnapshotPayload.Type

export type ClaimableIdlePane
  = | {
    readonly kind: 'existing_ws'
    readonly workspaceId: string
    readonly tabId: string
    readonly paneId: string
  }
  | {
    readonly kind: 'default_first_window'
    readonly workspaceId: string
    readonly tabId: string
    readonly paneId: string
  }

export function isIdleShellProcessInfo(info: HerdrProcessInfo): boolean {
  if (
    !Number.isSafeInteger(info.shell_pid)
    || info.shell_pid <= 0
    || !Number.isSafeInteger(info.foreground_process_group_id)
    || info.foreground_process_group_id <= 0
    || info.foreground_process_group_id !== info.shell_pid
  ) {
    return false
  }
  if (info.foreground_processes !== undefined) {
    for (const proc of info.foreground_processes) {
      if (proc.pid !== info.shell_pid)
        return false
    }
  }
  return true
}

function isDefaultUnlabeledWorkspace(label: string): boolean {
  const trimmed = String.trim(label)
  return trimmed.length === 0 || trimmed === 'default' || trimmed === 'Workspace 1'
}

function normalizeDirPath(dir: string): string {
  return String.endsWith('/')(dir) && dir.length > 1
    ? String.slice(0, -1)(dir)
    : dir
}

export function pathWithinRoot(candidate: string, rootPath: string): boolean {
  const normCandidate = normalizeDirPath(candidate)
  const normRoot = normalizeDirPath(rootPath)
  return normCandidate === normRoot || String.startsWith(`${normRoot}/`)(normCandidate)
}

function paneMatchesRoot(
  pane: typeof HerdrPaneRow.Type,
  workspaceRoot: string,
): boolean {
  for (const candidate of [pane.foreground_cwd, pane.cwd]) {
    if (!Predicate.isString(candidate) || candidate.length === 0)
      continue
    if (pathWithinRoot(candidate, workspaceRoot))
      return true
  }
  return false
}

export function parseHerdrSnapshotJson(raw: string): Option.Option<HerdrSnapshot> {
  const parsed = decodeHerdrSnapshot(raw)
  if (Option.isNone(parsed))
    return Option.none()
  const snap = parsed.value.result?.snapshot ?? parsed.value.snapshot
  return snap !== undefined
    ? Option.some(snap)
    : Option.none()
}

export function parseHerdrPluginContextJson(raw: string): Option.Option<typeof HerdrPluginContextPayload.Type> {
  return decodeHerdrPluginContext(raw)
}

const SAFE_SHELL_TOKEN = /^[\w./:@=-]+$/u

function shellQuoteArg(arg: string): string {
  if (arg.length > 0 && SAFE_SHELL_TOKEN.test(arg))
    return arg
  return `'${String.replace(/'/gu, '\'\\\'\'')(arg)}'`
}

export function buildFirstmatePaneCommand(
  workspaceId: WorkspaceId,
  piArgs: ReadonlyArray<string>,
): string {
  return Array.join([
    'env',
    `ANCHOR_WORKSPACE=${workspaceId}`,
    'ANCHOR_ROLE=firstmate',
    'pi',
    ...Array.map(piArgs, shellQuoteArg),
  ], ' ')
}

export function findLiveFirstmateTabInSnapshot(
  snap: HerdrSnapshot,
  options: {
    readonly workspaceRoot: string
  },
): Option.Option<string> {
  const firstmateWsIds = new Set(
    Array.map(
      Array.filter(snap.workspaces, w => w.label === 'firstmate'),
      w => w.workspace_id,
    ),
  )

  const byDisplayAgent = Array.filter(snap.agents, (a) => {
    if (a.display_agent !== 'firstmate' || a.launch_pending === true || a.agent_status === 'exited')
      return false
    const pane = Array.findFirst(snap.panes, p => p.pane_id === a.pane_id)
    return Option.isSome(pane) && paneMatchesRoot(pane.value, options.workspaceRoot)
  })
  if (byDisplayAgent.length === 1 && byDisplayAgent[0] !== undefined)
    return Option.some(byDisplayAgent[0].tab_id)

  const byFirstmateWsAgent = Array.filter(snap.agents, (a) => {
    if (a.agent !== 'pi' || a.launch_pending === true || a.agent_status === 'exited')
      return false
    if (!firstmateWsIds.has(a.workspace_id))
      return false
    const pane = Array.findFirst(snap.panes, p => p.pane_id === a.pane_id)
    return Option.isSome(pane) && paneMatchesRoot(pane.value, options.workspaceRoot)
  })
  if (byFirstmateWsAgent.length === 1 && byFirstmateWsAgent[0] !== undefined)
    return Option.some(byFirstmateWsAgent[0].tab_id)

  const byFirstmateWsPane = Array.filter(snap.panes, (p) => {
    if (p.agent !== 'pi')
      return false
    if (!paneMatchesRoot(p, options.workspaceRoot))
      return false
    return p.display_agent === 'firstmate' || firstmateWsIds.has(p.workspace_id)
  })
  if (byFirstmateWsPane.length === 1 && byFirstmateWsPane[0] !== undefined)
    return Option.some(byFirstmateWsPane[0].tab_id)

  return Option.none()
}

export function findCurrentInPlaceFirstmatePane(
  snap: HerdrSnapshot,
  options: {
    readonly currentPaneId: string
    readonly workspaceRoot: string
    readonly workspaceLabel: string
  },
): Option.Option<ClaimableIdlePane> {
  const paneOpt = Array.findFirst(snap.panes, p => p.pane_id === options.currentPaneId)
  if (Option.isNone(paneOpt))
    return Option.none()
  const pane = paneOpt.value
  if (pane.agent !== undefined && pane.agent !== null)
    return Option.none()
  if (!paneMatchesRoot(pane, options.workspaceRoot))
    return Option.none()
  const tabPanes = Array.filter(snap.panes, p => p.tab_id === pane.tab_id)
  if (tabPanes.length !== 1)
    return Option.none()
  const wsOpt = Array.findFirst(snap.workspaces, w => w.workspace_id === pane.workspace_id)
  if (Option.isNone(wsOpt))
    return Option.none()
  if (wsOpt.value.label === options.workspaceLabel) {
    return Option.some<ClaimableIdlePane>({
      kind: 'existing_ws',
      workspaceId: wsOpt.value.workspace_id,
      tabId: pane.tab_id,
      paneId: pane.pane_id,
    })
  }
  if (snap.workspaces.length === 1 && isDefaultUnlabeledWorkspace(wsOpt.value.label)) {
    return Option.some<ClaimableIdlePane>({
      kind: 'default_first_window',
      workspaceId: wsOpt.value.workspace_id,
      tabId: pane.tab_id,
      paneId: pane.pane_id,
    })
  }
  return Option.none()
}

export function findClaimableIdlePaneInSnapshot(
  snap: HerdrSnapshot,
  options: {
    readonly workspaceRoot: string
    readonly workspaceLabel: string
  },
): Option.Option<ClaimableIdlePane> {
  const isEmptyUnassignedSinglePane = (pane: typeof HerdrPaneRow.Type) => {
    if (pane.agent !== undefined && pane.agent !== null)
      return false
    if (!paneMatchesRoot(pane, options.workspaceRoot))
      return false
    const tabPanes = Array.filter(snap.panes, p => p.tab_id === pane.tab_id)
    if (tabPanes.length !== 1)
      return false
    if (Array.some(snap.agents, a => a.pane_id === pane.pane_id && a.agent_status !== 'exited'))
      return false
    return true
  }

  const existingWs = Array.findFirst(snap.workspaces, w => w.label === options.workspaceLabel)
  if (Option.isSome(existingWs)) {
    const idleInWs = Array.findFirst(
      snap.panes,
      p => p.workspace_id === existingWs.value.workspace_id && isEmptyUnassignedSinglePane(p),
    )
    if (Option.isSome(idleInWs)) {
      return Option.some<ClaimableIdlePane>({
        kind: 'existing_ws',
        workspaceId: existingWs.value.workspace_id,
        tabId: idleInWs.value.tab_id,
        paneId: idleInWs.value.pane_id,
      })
    }
    return Option.none()
  }

  if (snap.workspaces.length === 1 && snap.panes.length === 1 && snap.agents.length === 0) {
    const soleWs = snap.workspaces[0]
    const solePane = snap.panes[0]
    if (
      soleWs !== undefined
      && solePane !== undefined
      && solePane.workspace_id === soleWs.workspace_id
      && isDefaultUnlabeledWorkspace(soleWs.label)
      && isEmptyUnassignedSinglePane(solePane)
    ) {
      return Option.some<ClaimableIdlePane>({
        kind: 'default_first_window',
        workspaceId: soleWs.workspace_id,
        tabId: solePane.tab_id,
        paneId: solePane.pane_id,
      })
    }
  }

  return Option.none()
}

export function matchStationTabInSnapshot(
  snap: HerdrSnapshot,
  target: FocusStationTarget,
): Option.Option<string> {
  if (target.herdrTabId !== undefined) {
    const byTab = Array.findFirst(snap.panes, p => p.tab_id === target.herdrTabId)
    if (Option.isSome(byTab))
      return Option.some(byTab.value.tab_id)
  }
  const hasLiveAgentOnPane = (pane: typeof HerdrPaneRow.Type) =>
    (Predicate.isString(pane.agent) && pane.agent.length > 0)
    || Array.some(
      snap.agents,
      a => a.pane_id === pane.pane_id && a.launch_pending !== true && a.agent_status !== 'exited',
    )
  const byDisplay = Array.filter(snap.panes, (p) => {
    if (p.display_agent !== target.displayAgent)
      return false
    if (!hasLiveAgentOnPane(p))
      return false
    return paneMatchesRoot(p, target.workspaceRoot)
  })
  if (byDisplay.length === 1 && byDisplay[0] !== undefined)
    return Option.some(byDisplay[0].tab_id)

  const byAgent = Array.filter(snap.agents, (a) => {
    if (a.display_agent !== target.displayAgent || a.launch_pending === true || a.agent_status === 'exited')
      return false
    const pane = Array.findFirst(snap.panes, p => p.pane_id === a.pane_id)
    return Option.isSome(pane) && paneMatchesRoot(pane.value, target.workspaceRoot)
  })
  if (byAgent.length === 1 && byAgent[0] !== undefined)
    return Option.some(byAgent[0].tab_id)
  return Option.none()
}
