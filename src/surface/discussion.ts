// Local Pi discussion channel. The source session ID only addresses a Context-Only note, never a Wire credential.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { assertPrivateDir, assertPrivateFile, call, digest, readSecretFile, socketPathFor } from '../client/wire.js'
import { decode, Echo, Id, requireThat as check } from '../wire/schema.js'
import { defaultRuntimeDir } from './config.js'

export interface Discussion { topic: string; originSession: string; root: string; session: string }
export interface MateConnection { trackId: string; workspace: string; generation: string;
  access: { secret: string; socketPath: string; generation: string } }
export function discussion(ctx: ExtensionContext): Discussion | undefined {
  const entries = ctx.sessionManager.getEntries?.() ?? []
  const marker = entries.findLast(e => e.type === 'custom' && e.customType === 'anchor.branch')
  if (marker?.type !== 'custom') return undefined
  const file = ctx.sessionManager.getSessionFile()
  const data = marker.data as { topic: string; originSession: string }
  if (!file || !data?.topic || !data.originSession) return undefined
  const root = dirname(dirname(dirname(dirname(file))))
  if (dirname(file) !== join(root, '.anchor', 'sessions', 'branches')) return undefined
  return { ...data, root, session: ctx.sessionManager.getSessionId() }
}
function address(root: string, session: string) {
  return join(root, '.anchor', 'sessions', 'branches', `return-${digest(session)}`)
}
export function returnDiscussion(branch: Discussion, text: string) {
  check(text.trim() && text.length <= 32768, 'INVALID_FIELDS')
  const dir = assertPrivateDir(address(branch.root, branch.originSession), 'UNSAFE_SESSION_DIRECTORY', true)
  const tmp = join(dir, randomUUID())
  writeFileSync(tmp, JSON.stringify({ topic: branch.topic, text }), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, `${tmp}.json`)
}
export function receiveDiscussions(root: string, session: string, show: (message: string) => void) {
  const dir = address(root, session)
  if (!existsSync(dir)) return
  assertPrivateDir(dir, 'UNSAFE_SESSION_DIRECTORY')
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const path = join(dir, file)
    assertPrivateFile(path, 'UNSAFE_FILE')
    const { topic, text } = JSON.parse(readFileSync(path, 'utf8'))
    show(`Branch · ${topic} · Context-Only (not approval)\n${text}`)
    unlinkSync(path)
  }
}
function branchKey(runtime: string, branch: Discussion) {
  return join(runtime, 'keys', `branch-${digest(`${branch.root}/${branch.session}`)}.key`)
}
export async function enrollment(branch: Discussion): Promise<MateConnection | 'historical' | 'unavailable' | undefined> {
  const runtime = defaultRuntimeDir()
  const key = branchKey(runtime, branch)
  if (!existsSync(key)) return undefined
  const access = { socketPath: socketPathFor(runtime), generation: '1', secret: readSecretFile(key) }
  const identity = await call(access, { workspace: branch.root, command: { verb: 'identity' } })
  if (identity.state === 'rejected') {
    // A reserved key is not an enrollment. An obsolete binding, however, is never a fresh discussion.
    if (identity.code === 'UNCONFIRMED' || identity.code === 'UNBOUND') return undefined
    if (identity.code === 'STALE_BINDING') return 'historical'
  }
  if (identity.state !== 'read') return 'unavailable'
  const id = identity.result as { station: { _tag: string; trackId: string }; generation: number }
  check(id.station._tag === 'Mate' && id.generation === 1, 'STALE_BINDING')
  return { trackId: id.station.trackId, generation: '1', workspace: branch.root, access }
}
/** The user approves an invitation here, in the target session. Only its distinct key can commit both facts. */
export async function promote(branch: Discussion, ctx: ExtensionCommandContext, name: string) {
  const trackId = decode(Id)(name)
  check(ctx.hasUI && ctx.model && ctx.isIdle() && ctx.sessionManager.getSessionId() === branch.session, 'NOT_READY')
  check(await ctx.ui.confirm('Enroll this discussion?', `Create parked Track ${trackId} in ${branch.root} and bind this Pi session as its companion Mate?`), 'USER_REQUIRED')
  const previous = await enrollment(branch)
  check(!previous, previous === 'unavailable' ? 'WIRE_UNAVAILABLE' : 'STALE_BINDING', 'Reopen this session to reconcile its existing enrollment.')
  const runtime = defaultRuntimeDir()
  const socketPath = socketPathFor(runtime)
  const operator = { socketPath, secret: readSecretFile(join(runtime, 'operator.key')) }
  const workspace = branch.root
  const endpoint = await call(operator, { workspace, command: { verb: 'endpoint' } })
  check(endpoint.state === 'read', 'WIRE_UNAVAILABLE')
  const current = endpoint.result as { endpoint: string; workspace: string; daemonId: string }
  assertPrivateDir(join(runtime, 'keys'), 'UNSAFE_DIRECTORY', true)
  const key = branchKey(runtime, branch)
  if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  const secret = readSecretFile(key)
  const claim = digest(secret)
  const request = { verb: 'branch.invite', trackId, session: branch.session, claim, title: branch.topic,
    model: `${ctx.model.provider}/${ctx.model.id}` }
  // Each explicit decision is a new operation. The daemon reuses the live echo for the same offer,
  // or invalidates it atomically when the user changes the target before confirmation.
  const invitation = await call(operator, { workspace, opId: randomUUID(), command: request })
  check(invitation.state === 'committed', 'INVALID_INVITATION', JSON.stringify(invitation))
  const echo = decode(Echo)((invitation.result as { echo: unknown }).echo)
  check(echo.endpoint === current.endpoint && echo.workspace === current.workspace && echo.daemonId === current.daemonId &&
    echo.trackId === trackId && ctx.sessionManager.getSessionId() === branch.session, 'ECHO_MISMATCH')
  const result = await call({ socketPath, secret }, { workspace, opId: `enroll-${echo.offerId}`,
    command: { verb: 'assignment.confirm', echo, resumeHandle: `pi:${branch.session}` } })
  check(result.state === 'committed', 'UNCONFIRMED', JSON.stringify(result))
  const bound = await enrollment(branch)
  check(bound && typeof bound !== 'string' && bound.trackId === trackId, 'REPAIR_REQUIRED', 'Enrollment committed. Reopen this session; do not create a second Track.')
  return bound
}
