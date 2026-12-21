// North@3581870 projects/anchor/{architecture#transport,lifecycle,surface} — interactive managed pi & agy Mates.
// Strictly above Seam 1 Wire. Zero Herdr probing of agy conversationId (immune to subagent UUID overwrite).
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as S from 'effect/Schema'
import { decode, Id, requireThat as check, Text, ViewSummary, type TrackId } from '../wire/schema.js'
import { assertPrivateDir, assertPrivateFile, call, digest, readSecretFile, type Access } from '../client/wire.js'
import {
  AgyEffortLevel, HostKind, mapThinkingToAgyEffort, resolveRolePreset, ThinkingLevel,
  type GlobalConfig,
} from './config.js'
import { createHerdrSurface, type HerdrSurface, type HerdrTabSpec } from './herdr.js'

const opt = S.optionalKey
const parseView = decode(ViewSummary)
const packageRoot = fileURLToPath(new URL('../..', import.meta.url))
const replyError = (r: Awaited<ReturnType<typeof call>>) =>
  (r.state === 'rejected' || r.state === 'unknown' ? `${r.code}: ${r.reason}` : `Unexpected reply state: ${r.state}`)

export const InteractiveSessionRecord = S.Struct({
  trackId: Id,
  host: HostKind,
  generation: S.Int.check(S.isGreaterThanOrEqualTo(1)),
  keyFile: Text,
  model: Text,
  preset: opt(Id),
  thinking: opt(ThinkingLevel),
  effort: opt(AgyEffortLevel),
  piAgentDir: opt(Text),
  sessionFile: opt(Text),
  conversationId: opt(Text),
  launchId: Id,
  updatedAt: S.Int.check(S.isGreaterThanOrEqualTo(0)),
})
export type InteractiveSessionRecord = typeof InteractiveSessionRecord.Type
const parseRecord = decode(InteractiveSessionRecord)

export type AgyConversationCreator = (input: {
  readonly title: string
  readonly model?: string
  readonly trackId: string
}) => Promise<string | undefined>

export type InteractiveProcessRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string | undefined> },
) => { readonly status: number | null; readonly error?: Error }

export interface InteractiveMateOptions {
  readonly kind: 'dispatch' | 'handover' | 'resume'
  readonly trackId: TrackId
  readonly workspace: string
  readonly runtime: string
  readonly access: Access
  readonly config: GlobalConfig
  readonly preset?: string
  readonly host?: HostKind
  readonly model?: string
  readonly thinking?: ThinkingLevel
  readonly effort?: AgyEffortLevel
  readonly expectedGeneration?: number
  readonly takeoverBasis?: string
  readonly conversationId?: string
  readonly dryRun?: boolean
  readonly herdr?: HerdrSurface
  readonly createAgyConversation?: AgyConversationCreator
  readonly runLocal?: InteractiveProcessRunner
}

export interface InteractiveMateOutcome {
  readonly ok: true
  readonly mode: 'interactive'
  readonly kind: 'dispatch' | 'handover' | 'resume'
  readonly host: HostKind
  readonly trackId: string
  readonly generation: number
  readonly command: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly sessionRecordPath: string
  readonly sessionFile?: string
  readonly conversationId?: string
  readonly herdr?: { readonly workspaceId: string; readonly tabId: string; readonly paneId: string }
  readonly message: string
}

export function interactiveSessionsDir(workspace: string): string {
  return join(workspace, '.anchor', 'sessions', 'interactive')
}
export function sessionRecordPath(workspace: string, trackId: string): string {
  return join(interactiveSessionsDir(workspace), `${trackId}.json`)
}
export function readInteractiveSession(workspace: string, trackId: string): InteractiveSessionRecord | undefined {
  const file = sessionRecordPath(workspace, trackId)
  if (!existsSync(file)) return undefined
  assertPrivateFile(file, 'INVALID_SESSION')
  return parseRecord(JSON.parse(readFileSync(file, 'utf8')))
}
export function writeInteractiveSession(workspace: string, record: InteractiveSessionRecord): string {
  const valid = parseRecord(record)
  const sessionsRoot = assertPrivateDir(join(workspace, '.anchor', 'sessions'), 'UNSAFE_SESSION_DIRECTORY', true)
  const dir = assertPrivateDir(join(sessionsRoot, 'interactive'), 'UNSAFE_SESSION_DIRECTORY', true)
  const file = join(dir, `${valid.trackId}.json`)
  writeFileSync(file, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600, flush: true })
  return file
}
export function setAgyConversationId(workspace: string, trackId: string, conversationId: string): InteractiveSessionRecord {
  const cleanId = conversationId.trim()
  check(cleanId.length > 0 && !/\s/.test(cleanId), 'INVALID_FIELDS', 'conversationId must be a non-empty token without whitespace')
  const existing = readInteractiveSession(workspace, trackId)
  check(existing, 'NO_SESSION_REFERENCE', `No interactive session record found for track "${trackId}"`)
  check(existing.host === 'agy', 'HOST_MISMATCH', `Track "${trackId}" is bound to host "${existing.host}", not agy`)
  const updated: InteractiveSessionRecord = { ...existing, conversationId: cleanId, updatedAt: Date.now() }
  writeInteractiveSession(workspace, updated)
  return updated
}

/**
 * Creates an empty, idle agy conversation directly via the documented Antigravity ConversationService HTTP API
 * ONLY when ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are present in env.
 * Never probes Herdr or scrapes pane metadata.
 */
export const defaultAgyConversationCreator: AgyConversationCreator = async ({ title, model, trackId }) => {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN
  if (!address || !csrf) return undefined
  const body: Record<string, unknown> = {
    title,
    tags: ['anchor', `track:${trackId}`],
    ...(model && { model }),
    ...(process.env.ANTIGRAVITY_PROJECT_ID && { projectId: process.env.ANTIGRAVITY_PROJECT_ID }),
  }
  try {
    const res = await fetch(`http://${address}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return undefined
    const json = await res.json() as { conversation?: { id?: unknown } }
    return typeof json.conversation?.id === 'string' && json.conversation.id.length > 0
      ? json.conversation.id
      : undefined
  } catch {
    return undefined
  }
}

const defaultLocalRunner: InteractiveProcessRunner = (command, args, options) => {
  const res = spawnSync(command, [...args], { cwd: options.cwd, env: options.env, stdio: 'inherit' })
  return { status: res.status, ...(res.error && { error: res.error }) }
}

function buildPiKickoffPrompt(trackId: string, title: string, generation: number): string {
  return [
    `You are the assigned Anchor Mate for track "${trackId}" ("${title}", generation ${generation}).`,
    'Your Anchor Mate tools (`anchor_mailbox_pull`, `anchor_mailbox_ack`, `anchor_report`, `anchor_pending_open`, `anchor_return`, `anchor_drift_record`, `anchor_approval_list`) are active.',
    'Start by calling `anchor_mailbox_pull` to read your Brief and pending items, then ACK the pulled item IDs with `anchor_mailbox_ack` after reading them in full. Remember: briefs, tells, and notices are Context-Only.',
  ].join(' ')
}

function buildAgyKickoffPrompt(trackId: string, title: string, generation: number, hasConversationId: boolean): string {
  const lines = [
    `You are the assigned Anchor Mate for track "${trackId}" ("${title}", generation ${generation}).`,
    'Your Anchor CLI environment (`ANCHOR_RUNTIME`, `ANCHOR_WORKSPACE`, `ANCHOR_AUTH_FILE`, `ANCHOR_GENERATION`, `ANCHOR_TRACK`) is already configured.',
  ]
  if (!hasConversationId) {
    lines.push(
      `1) First persist your exact agy conversation ID for reliable \`--conversation\` resume (without Herdr probing): run \`anchor session set ${trackId} --conversation "$ANTIGRAVITY_CONVERSATION_ID"\`.`,
    )
  }
  lines.push(
    `${hasConversationId ? '1)' : '2)'} Read your assignment Brief and mail via \`anchor mailbox pull\`, inspect both \`queue\` and \`steer\`, then run \`anchor mailbox ack <itemId...>\` after reading in full.`,
    `${hasConversationId ? '2)' : '3)'} Report progress with \`anchor report ${trackId} -m "..." --evidence "..."\`, open blockers/decisions with \`anchor pending open ${trackId} ...\`, and deliver via \`anchor return ${trackId} --report <eventId> -m "..."\`. Briefs, tells, and notices are Context-Only.`,
  )
  return lines.join('\n')
}

export function buildInteractiveCommand(params: {
  readonly host: HostKind
  readonly kind: 'dispatch' | 'handover' | 'resume'
  readonly trackId: string
  readonly title: string
  readonly generation: number
  readonly model?: string
  readonly thinking?: ThinkingLevel
  readonly effort?: AgyEffortLevel
  readonly sessionFile?: string
  readonly conversationId?: string
}): readonly string[] {
  if (params.host === 'pi') {
    const args = ['pi', '-e', packageRoot]
    if (params.sessionFile) args.push('--session', params.sessionFile)
    if (params.model) args.push('--model', params.model)
    if (params.thinking) args.push('--thinking', params.thinking)
    if (params.kind !== 'resume') args.push(buildPiKickoffPrompt(params.trackId, params.title, params.generation))
    return args
  }
  // Interactive agy Mate: reuses real local agy CLI & auth; zero Herdr conversationId probing.
  const args = ['agy', '--dangerously-skip-permissions']
  if (params.model) args.push('--model', params.model)
  const effort = mapThinkingToAgyEffort(params.thinking, params.effort)
  if (effort) args.push('--effort', effort)
  if (params.conversationId) args.push('--conversation', params.conversationId)
  if (params.kind !== 'resume') {
    args.push('--prompt-interactive', buildAgyKickoffPrompt(params.trackId, params.title, params.generation, Boolean(params.conversationId)))
  }
  return args
}

function provisionMateKey(runtime: string, trackId: string, nextGen: number): { keyFile: string; claim: string } {
  const keysDir = assertPrivateDir(join(runtime, 'keys'), 'UNSAFE_DIRECTORY', true)
  const keyFile = join(keysDir, `${trackId}-g${nextGen}-${randomUUID().slice(0, 8)}.key`)
  writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  return { keyFile, claim: digest(readSecretFile(keyFile)) }
}

function isInsideDir(filePath: string, rootDir: string): boolean {
  const rel = relative(resolve(rootDir), resolve(filePath))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

export async function launchInteractiveMate(options: InteractiveMateOptions): Promise<InteractiveMateOutcome> {
  const viewReply = await call(options.access, { workspace: options.workspace, command: { verb: 'view' } })
  check(viewReply.state === 'read', 'BAD_SNAPSHOT', replyError(viewReply))
  const view = parseView(viewReply.result)
  const track = view.now.find(t => t && typeof t === 'object' && 'trackId' in t && t.trackId === options.trackId) as {
    trackId: TrackId
    title: string
    generation: number
    assignment: { mode: string; host: string; model: string; preset?: string; generation: number } | null
  } | undefined
  check(track, 'NO_ACTIVE_TRACK', `Track "${options.trackId}" not found in active Now tracks`)

  const herdr = options.herdr ?? createHerdrSurface(options.config.surface)
  const recordFile = sessionRecordPath(options.workspace, options.trackId)

  if (options.kind === 'resume') {
    const record = readInteractiveSession(options.workspace, options.trackId)
    check(record, 'NO_SESSION_REFERENCE', `No interactive session record at ${recordFile}; use --new for explicit handover.`)
    check(existsSync(record.keyFile), 'INVALID_KEY', `Mate key file missing at ${record.keyFile}; use --new for explicit handover.`)
    let conversationId = options.conversationId ?? record.conversationId
    if (record.host === 'pi') {
      check(record.sessionFile && isInsideDir(record.sessionFile, interactiveSessionsDir(options.workspace)) && existsSync(record.sessionFile),
        'NO_SESSION_REFERENCE', `Pi session JSONL missing for "${options.trackId}" (${record.sessionFile ?? 'none'}); use --new for handover.`)
    } else {
      check(conversationId, 'NO_SESSION_REFERENCE',
        `agy conversationId not yet recorded for "${options.trackId}". Run \`anchor session set ${options.trackId} --conversation <id>\`, pass --conversation <id>, or use --new for explicit handover.`)
      if (options.conversationId && options.conversationId !== record.conversationId && !options.dryRun) {
        setAgyConversationId(options.workspace, options.trackId, options.conversationId)
      }
    }
    const command = buildInteractiveCommand({
      host: record.host,
      kind: 'resume',
      trackId: record.trackId,
      title: track.title,
      generation: record.generation,
      model: options.model ?? record.model,
      ...(options.thinking !== undefined ? { thinking: options.thinking } : record.thinking !== undefined && { thinking: record.thinking }),
      ...(options.effort !== undefined ? { effort: options.effort } : record.effort !== undefined && { effort: record.effort }),
      ...(record.sessionFile !== undefined && { sessionFile: record.sessionFile }),
      ...(conversationId !== undefined && { conversationId }),
    })
    const env: Record<string, string> = {
      ANCHOR_RUNTIME: options.runtime,
      ANCHOR_WORKSPACE: options.workspace,
      ANCHOR_AUTH_FILE: record.keyFile,
      ANCHOR_GENERATION: String(record.generation),
      ANCHOR_TRACK: record.trackId,
      ...(record.host === 'pi' && { ANCHOR_ROLE: 'mate', ANCHOR_AUTOCONNECT: '1' }),
      ...(record.host === 'pi' && record.piAgentDir && { PI_CODING_AGENT_DIR: record.piAgentDir }),
      ...(record.host === 'agy' && { ANCHOR_SESSION_RECORD: recordFile }),
      ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }),
    }
    if (options.dryRun) {
      return {
        ok: true, mode: 'interactive', kind: 'resume', host: record.host, trackId: record.trackId,
        generation: record.generation, command, env, sessionRecordPath: recordFile,
        ...(record.sessionFile !== undefined && { sessionFile: record.sessionFile }),
        ...(conversationId !== undefined && { conversationId }),
        message: `Dry-run resume (${record.host}): ${command.join(' ')}`,
      }
    }
    return deliverInteractiveLaunch({
      kind: 'resume', host: record.host, trackId: record.trackId, generation: record.generation,
      workspace: options.workspace, command, env, recordFile, herdr,
      ...(record.sessionFile !== undefined && { sessionFile: record.sessionFile }),
      ...(conversationId !== undefined && { conversationId }),
      ...(options.runLocal && { runLocal: options.runLocal }),
    })
  }

  // Fresh dispatch or explicit handover
  if (options.kind === 'dispatch') {
    check(!track.assignment, 'ASSIGNMENT_CONFLICT', `Track "${options.trackId}" already has an assignment; use handover or open --new.`)
  } else {
    check(track.assignment, 'NO_ACTIVE_TRACK', `Track "${options.trackId}" has no existing assignment to hand over; use dispatch.`)
    check(options.takeoverBasis && options.takeoverBasis.trim().length > 0, 'INVALID_FIELDS', 'Handover requires --basis')
  }

  const profile = resolveRolePreset(options.config, 'mate', {
    ...(options.preset !== undefined && { preset: options.preset }),
    ...(options.host !== undefined && { host: options.host }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.thinking !== undefined && { thinking: options.thinking }),
    ...(options.effort !== undefined && { effort: options.effort }),
  })
  const host: HostKind = options.host ?? profile.host ?? 'pi'
  const model = options.model ?? profile.model
  check(model, 'PRESET_REQUIRED', `No model configured for interactive ${host} Mate; configure a preset or pass --model`)
  const thinking = options.thinking ?? profile.thinking
  const effort = mapThinkingToAgyEffort(thinking, options.effort ?? profile.effort)
  const expectedGeneration = options.expectedGeneration ?? track.generation
  const nextGen = expectedGeneration + 1
  const launchId = randomUUID()
  const sessionFile = host === 'pi' ? join(interactiveSessionsDir(options.workspace), `${options.trackId}-${launchId}.jsonl`) : undefined

  if (options.dryRun) {
    const previewCommand = buildInteractiveCommand({
      host, kind: options.kind, trackId: options.trackId, title: track.title, generation: nextGen, model,
      ...(thinking !== undefined && { thinking }),
      ...(effort !== undefined && { effort }),
      ...(sessionFile !== undefined && { sessionFile }),
      ...(options.conversationId !== undefined && { conversationId: options.conversationId }),
    })
    const previewEnv: Record<string, string> = {
      ANCHOR_RUNTIME: options.runtime,
      ANCHOR_WORKSPACE: options.workspace,
      ANCHOR_GENERATION: String(nextGen),
      ANCHOR_TRACK: options.trackId,
      ...(host === 'pi' && { ANCHOR_ROLE: 'mate', ANCHOR_AUTOCONNECT: '1' }),
      ...(host === 'pi' && profile.piAgentDir && { PI_CODING_AGENT_DIR: profile.piAgentDir }),
      ...(host === 'agy' && { ANCHOR_SESSION_RECORD: recordFile }),
    }
    return {
      ok: true, mode: 'interactive', kind: options.kind, host, trackId: options.trackId,
      generation: nextGen, command: previewCommand, env: previewEnv, sessionRecordPath: recordFile,
      ...(sessionFile !== undefined && { sessionFile }),
      ...(options.conversationId !== undefined && { conversationId: options.conversationId }),
      message: `Dry-run ${options.kind} (${host}): ${previewCommand.join(' ')}`,
    }
  }

  let conversationId = options.conversationId
  if (host === 'agy' && !conversationId) {
    const creator = options.createAgyConversation ?? defaultAgyConversationCreator
    conversationId = await creator({
      title: `mate:${options.trackId} — ${track.title}`,
      model,
      trackId: options.trackId,
    })
  }

  const { keyFile, claim } = provisionMateKey(options.runtime, options.trackId, nextGen)
  const wireVerb = options.kind === 'dispatch' ? 'assignment.attach' : 'assignment.handover'
  const offerCmd = {
    verb: wireVerb,
    trackId: options.trackId,
    host,
    model,
    claim,
    expectedGeneration,
    ...(profile.preset !== undefined && { preset: profile.preset }),
    ...((effort ?? thinking) !== undefined && { thinking: effort ?? thinking }),
    ...(options.kind === 'handover' && { takeoverBasis: options.takeoverBasis! }),
  }
  const offerReply = await call(options.access, { workspace: options.workspace, opId: randomUUID(), command: offerCmd })
  check(offerReply.state === 'committed', 'HOST_FAILURE', replyError(offerReply))
  const echo = (offerReply.result as { echo?: unknown }).echo
  check(echo, 'BAD_SNAPSHOT', 'Missing assignment confirmation echo from daemon')

  const resumeHandle = host === 'pi'
    ? sessionFile!
    : conversationId ? `agy:${conversationId}` : `agy:session:${launchId}`
  const mateAccess: Access = { socketPath: options.access.socketPath, secret: readSecretFile(keyFile) }
  const confirmReply = await call(mateAccess, {
    workspace: options.workspace,
    opId: randomUUID(),
    command: { verb: 'assignment.confirm', echo, resumeHandle },
  })
  check(confirmReply.state === 'committed', 'HOST_FAILURE', replyError(confirmReply))
  const committedGen = (confirmReply.result as { assignment?: { generation?: number } }).assignment?.generation ?? nextGen

  const record: InteractiveSessionRecord = {
    trackId: options.trackId,
    host,
    generation: committedGen,
    keyFile,
    model,
    ...(profile.preset !== undefined && { preset: profile.preset }),
    ...(thinking !== undefined && { thinking }),
    ...(effort !== undefined && { effort }),
    ...(host === 'pi' && profile.piAgentDir !== undefined && { piAgentDir: profile.piAgentDir }),
    ...(sessionFile !== undefined && { sessionFile }),
    ...(conversationId !== undefined && { conversationId }),
    launchId,
    updatedAt: Date.now(),
  }
  writeInteractiveSession(options.workspace, record)

  const command = buildInteractiveCommand({
    host, kind: options.kind, trackId: options.trackId, title: track.title, generation: committedGen, model,
    ...(thinking !== undefined && { thinking }),
    ...(effort !== undefined && { effort }),
    ...(sessionFile !== undefined && { sessionFile }),
    ...(conversationId !== undefined && { conversationId }),
  })
  const env: Record<string, string> = {
    ANCHOR_RUNTIME: options.runtime,
    ANCHOR_WORKSPACE: options.workspace,
    ANCHOR_AUTH_FILE: keyFile,
    ANCHOR_GENERATION: String(committedGen),
    ANCHOR_TRACK: options.trackId,
    ...(host === 'pi' && { ANCHOR_ROLE: 'mate', ANCHOR_AUTOCONNECT: '1' }),
    ...(host === 'pi' && profile.piAgentDir && { PI_CODING_AGENT_DIR: profile.piAgentDir }),
    ...(host === 'agy' && { ANCHOR_SESSION_RECORD: recordFile }),
    ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }),
  }

  return deliverInteractiveLaunch({
    kind: options.kind, host, trackId: options.trackId, generation: committedGen,
    workspace: options.workspace, command, env, recordFile, herdr,
    ...(sessionFile !== undefined && { sessionFile }),
    ...(conversationId !== undefined && { conversationId }),
    ...(options.runLocal && { runLocal: options.runLocal }),
  })
}

async function deliverInteractiveLaunch(params: {
  readonly kind: 'dispatch' | 'handover' | 'resume'
  readonly host: HostKind
  readonly trackId: string
  readonly generation: number
  readonly workspace: string
  readonly command: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly recordFile: string
  readonly sessionFile?: string
  readonly conversationId?: string
  readonly herdr: HerdrSurface
  readonly runLocal?: InteractiveProcessRunner
}): Promise<InteractiveMateOutcome> {
  if (params.herdr.enabled) {
    const spec: HerdrTabSpec = {
      workspaceLabel: params.trackId,
      tabLabel: `mate:${params.trackId} [${params.host}]`,
      cwd: params.workspace,
      command: params.command,
      env: params.env,
      focus: false,
    }
    const opened = await params.herdr.openTab(spec)
    if (opened.ok) {
      return {
        ok: true, mode: 'interactive', kind: params.kind, host: params.host,
        trackId: params.trackId, generation: params.generation,
        command: params.command, env: params.env, sessionRecordPath: params.recordFile,
        ...(params.sessionFile !== undefined && { sessionFile: params.sessionFile }),
        ...(params.conversationId !== undefined && { conversationId: params.conversationId }),
        herdr: { workspaceId: opened.workspaceId, tabId: opened.tabId, paneId: opened.paneId },
        message: `Launched interactive ${params.host} Mate for "${params.trackId}" (gen ${params.generation}) in Herdr workspace "${params.trackId}" (tab ${opened.tabId}, --no-focus).`,
      }
    }
  }

  // No Herdr (or Herdr unavailable): run interactively in local TTY, or return exact launch details in non-TTY / custom runner.
  if (params.runLocal || (process.stdin.isTTY && process.stdout.isTTY)) {
    const runner = params.runLocal ?? defaultLocalRunner
    const [exe, ...args] = params.command
    const res = runner(exe!, args, { cwd: params.workspace, env: { ...process.env, ...params.env } })
    if (res.error) throw res.error
    return {
      ok: true, mode: 'interactive', kind: params.kind, host: params.host,
      trackId: params.trackId, generation: params.generation,
      command: params.command, env: params.env, sessionRecordPath: params.recordFile,
      ...(params.sessionFile !== undefined && { sessionFile: params.sessionFile }),
      ...(params.conversationId !== undefined && { conversationId: params.conversationId }),
      message: `Interactive ${params.host} Mate for "${params.trackId}" (gen ${params.generation}) exited (code ${res.status ?? 0}).`,
    }
  }

  return {
    ok: true, mode: 'interactive', kind: params.kind, host: params.host,
    trackId: params.trackId, generation: params.generation,
    command: params.command, env: params.env, sessionRecordPath: params.recordFile,
    ...(params.sessionFile !== undefined && { sessionFile: params.sessionFile }),
    ...(params.conversationId !== undefined && { conversationId: params.conversationId }),
    message: `Bound interactive ${params.host} Mate for "${params.trackId}" (gen ${params.generation}). Start in a terminal:\n  ${Object.entries(params.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')} ${params.command.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' ')}`,
  }
}
