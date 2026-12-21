// A client never manufactures Mate credentials, confirms for a companion or chooses a terminal driver.
import { randomUUID } from 'node:crypto'
import { call, type Access } from '../client/wire.js'
import { decode, requireThat as check, ViewSummary } from '../wire/schema.js'
import type { GlobalConfig } from './config.js'

export interface InteractiveProcessRunner {
  (command: string, args: readonly string[], options: { cwd: string; env: Record<string, string | undefined> }):
    { status: number | null; error?: Error }
}
type Assignment = { mode: string; launchMode?: string; host: string; effort?: string }
export async function inspectTrack(access: Access, workspace: string, trackId: string) {
  const view = await call(access, { workspace, command: { verb: 'view' } })
  check(view.state === 'read', 'BAD_SNAPSHOT')
  const track = decode(ViewSummary)(view.result).now.find(t => t && typeof t === 'object' && 'trackId' in t && t.trackId === trackId) as
    { generation: number; assignment?: Assignment } | undefined
  check(track, 'NO_ACTIVE_TRACK')
  return track
}
export function checkResume(assignment: Assignment | undefined, mode: unknown, effort: unknown) {
  check(assignment?.mode === 'managed', 'NO_RESUMABLE_ASSIGNMENT', 'Companion: use its own application or explicit handover.')
  check((!mode || mode === (assignment.launchMode ?? 'headless')) && (!effort || effort === assignment.effort),
    'PRESET_CONFLICT', 'Resume uses the original mode and effort. Use handover to change the profile.')
}
export async function openMate(options: {
  trackId: string; workspace: string; access: Access; config: GlobalConfig; takeoverNew?: boolean
  preset?: string; host?: string; model?: string; thinking?: string; effort?: string; headless?: boolean
  conversationId?: string; dryRun?: boolean; interactive?: boolean
}) {
  const { trackId, workspace, access } = options
  const track = await inspectTrack(access, workspace, trackId)
  const resume = track.assignment && !options.takeoverNew
  const launchMode = options.headless ? 'headless' : options.interactive ? 'interactive' : undefined
  if (resume) checkResume(track.assignment, launchMode, options.effort)
  check(!resume || !(options.preset || options.host || options.model || options.thinking), 'PRESET_CONFLICT', 'Resume uses the original profile. To change it, use --new.')
  const preset = options.preset ?? options.config.roles.mate
  const configured = preset ? options.config.presets[preset] : undefined
  const command = { trackId, expectedGeneration: track.generation,
    ...(resume ? { verb: 'assignment.resume', basis: 'anchor open' } : {
      ...(track.assignment ? { verb: 'assignment.handover', mode: 'managed', takeoverBasis: 'anchor open --new' } : { verb: 'assignment.dispatch' }),
      ...(options.preset && { preset: options.preset }), ...(options.host && { host: options.host }),
      ...(options.model && { model: options.model }), ...(options.thinking && { thinking: options.thinking }),
    }), ...(launchMode && { launchMode }), ...(options.effort && { effort: options.effort }),
    ...(options.conversationId && { conversation: options.conversationId }) }
  if (options.dryRun) return { ok: true as const, mode: launchMode ?? (resume ? track.assignment?.launchMode : configured?.mode) ?? 'headless',
    host: resume ? track.assignment?.host : options.host ?? configured?.host ?? 'pi', message: `Dry run only: ${JSON.stringify(command)}` }
  const opId = randomUUID()
  const reply = await call(access, { workspace, command, opId })
  check(reply.state === 'committed', 'HOST_FAILURE', `Reconcile ${opId}: ${JSON.stringify(reply)}`)
  const result = reply.result as { assignment: { host: string; launchMode?: string }; followUp?: { status: string } }
  check(result.followUp?.status === 'ready', 'REPAIR_REQUIRED', `Committed ${opId}; inspect operation and delivery before retrying.`)
  return { ok: true as const, host: result.assignment.host, mode: result.assignment.launchMode ?? 'headless',
    message: `${trackId}: ${command.verb} committed (${opId}).` }
}
