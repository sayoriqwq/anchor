import type { RegisterPiToolsOptions } from './tools/common'
import { registerCollabPiTools } from './tools/collab'
import { makePiToolRegistry } from './tools/common'
import { registerGovernancePiTools } from './tools/governance'

export type { PiToolRole } from './tools/common'

export function registerAnchorPiTools(options: RegisterPiToolsOptions): ReadonlyArray<string> {
  const registered: Array<string> = []
  const reg = makePiToolRegistry(options, registered)
  registerGovernancePiTools(reg)
  registerCollabPiTools(reg)
  return registered
}
