import type { PiToolRole, RegisterPiToolsOptions } from './tools/common'
import { registerCollabPiTools } from './tools/collab'
import { makePiToolRegistry } from './tools/common'
import { registerGovernancePiTools } from './tools/governance'

export type { PiToolRole }

const OBSERVER_TOOLS: ReadonlyArray<string> = [
  'anchor_view',
]

const SHARED_WRITABLE_TOOLS: ReadonlyArray<string> = [
  'anchor_track_summary',
  'anchor_decision_record',
  'anchor_ask_open',
  'anchor_ask_reply',
  'anchor_ask_reopen',
  'anchor_followup_update',
  'anchor_deliver_settle',
  'anchor_deliver_cancel',
  'anchor_track_retire',
]

const MATE_ONLY_TOOLS: ReadonlyArray<string> = [
  'anchor_mate_update',
  'anchor_deliver_submit',
  'anchor_deliver_evidence_provide',
  'anchor_coord_open',
]

const FIRSTMATE_ONLY_TOOLS: ReadonlyArray<string> = [
  'anchor_deliver_evidence_request',
  'anchor_deliver_escalate',
  'anchor_deliver_reopen',
  'anchor_bg_run',
  'anchor_coord_respond',
  'anchor_wake',
  'anchor_notice_ack',
]

export function anchorToolNamesForRole(role: PiToolRole | undefined): ReadonlyArray<string> {
  if (role === undefined)
    return []
  switch (role._tag) {
    case 'Observer':
      return OBSERVER_TOOLS
    case 'Firstmate':
      return [
        ...OBSERVER_TOOLS,
        ...SHARED_WRITABLE_TOOLS,
        ...FIRSTMATE_ONLY_TOOLS,
      ]
    case 'Mate':
      return [
        ...OBSERVER_TOOLS,
        ...SHARED_WRITABLE_TOOLS,
        ...MATE_ONLY_TOOLS,
      ]
  }
}

export function registerAnchorPiTools(options: RegisterPiToolsOptions): ReadonlyArray<string> {
  const registered: Array<string> = []
  const reg = makePiToolRegistry(options, registered)
  registerGovernancePiTools(reg)
  registerCollabPiTools(reg)
  return registered
}
