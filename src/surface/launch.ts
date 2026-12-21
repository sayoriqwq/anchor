// North@3581870 projects/anchor/{lifecycle#handover,surface#view} — interactive `anchor open` launcher.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, requireThat as check, TrackId, ViewSummary } from '../wire/schema.js'
import { start } from '../client/start.js'
import { call, readSecretFile } from '../client/wire.js'
import {
  loadGlobalConfig, resolveRolePreset, resolveRuntimeSocket, resolveWorkspaceAddress,
  type AgyEffortLevel, type HostKind, type ThinkingLevel,
} from './config.js'
import { createHerdrSurface, type HerdrSurface } from './herdr.js'
import {
  launchInteractiveMate, readInteractiveSession,
  type AgyConversationCreator, type InteractiveProcessRunner,
} from './mate.js'

const parseView = decode(ViewSummary)
const packageRoot = fileURLToPath(new URL('../..', import.meta.url))
const replyError = (r: Awaited<ReturnType<typeof call>>) =>
  (r.state === 'rejected' || r.state === 'unknown' ? `${r.code}: ${r.reason}` : `Unexpected reply state: ${r.state}`)

export interface OpenOptions {
  readonly workspace?: string
  readonly trackId?: string
  readonly takeoverNew?: boolean
  readonly preset?: string
  readonly host?: HostKind
  readonly model?: string
  readonly thinking?: ThinkingLevel
  readonly effort?: AgyEffortLevel
  readonly headless?: boolean
  readonly conversationId?: string
  readonly dryRun?: boolean
  readonly herdr?: HerdrSurface
  readonly createAgyConversation?: AgyConversationCreator
  readonly runLocal?: InteractiveProcessRunner
}

export async function openStation(options: OpenOptions): Promise<{
  ok: true
  message: string
  command?: readonly string[]
  host?: HostKind
  mode?: 'interactive' | 'headless'
  herdr?: { readonly workspaceId: string; readonly tabId: string; readonly paneId: string }
}> {
  const cfg = loadGlobalConfig()
  const { runtime, socketPath, explicit } = resolveRuntimeSocket()
  if (!explicit && process.env.ANCHOR_LIVE === undefined && process.env.PI_OFFLINE !== '1') {
    process.env.ANCHOR_LIVE = '1'
  }
  await start(runtime)
  const workspace = resolveWorkspaceAddress(options.workspace)
  const operatorFile = join(runtime, 'operator.key')
  check(existsSync(operatorFile), 'INSECURE_OPERATOR_KEY', `Operator key missing at ${operatorFile}`)
  const access = { socketPath, secret: readSecretFile(operatorFile, 'INSECURE_OPERATOR_KEY', 'INVALID_OPERATOR_KEY') }

  if (options.trackId) {
    const viewReply = await call(access, { workspace, command: { verb: 'view' } })
    check(viewReply.state === 'read', 'BAD_SNAPSHOT', replyError(viewReply))
    const view = parseView(viewReply.result)
    const track = view.now.find(t => t && typeof t === 'object' && 'trackId' in t && t.trackId === options.trackId) as
      { trackId: TrackId; generation: number; assignment: { mode: string; host: string; generation: number } | null; connection: string } | undefined
    check(track, 'NO_ACTIVE_TRACK', `Track "${options.trackId}" not found in Now`)

    const existingInteractive = readInteractiveSession(workspace, track.trackId)
    const profile = resolveRolePreset(cfg, 'mate', {
      ...(options.preset !== undefined && { preset: options.preset }),
      ...(options.host !== undefined && { host: options.host }),
      ...(options.model !== undefined && { model: options.model }),
      ...(options.thinking !== undefined && { thinking: options.thinking }),
      ...(options.effort !== undefined && { effort: options.effort }),
    })
    const effectiveHost = options.host ?? profile.host
    const wantsHeadless = Boolean(options.headless || (effectiveHost !== 'agy' && profile.mode === 'headless'))

    // Case 1: Resume existing interactive pi/agy Mate
    if (track.assignment && !options.takeoverNew && existingInteractive) {
      return launchInteractiveMate({
        kind: 'resume', trackId: track.trackId, workspace, runtime, access, config: cfg,
        ...(options.model !== undefined && { model: options.model }),
        ...(options.thinking !== undefined && { thinking: options.thinking }),
        ...(options.effort !== undefined && { effort: options.effort }),
        ...(options.conversationId !== undefined && { conversationId: options.conversationId }),
        ...(options.dryRun !== undefined && { dryRun: options.dryRun }),
        ...(options.herdr !== undefined && { herdr: options.herdr }),
        ...(options.runLocal !== undefined && { runLocal: options.runLocal }),
      })
    }

    // Case 2: External companion (non-interactive record) without --new
    if (track.assignment?.mode === 'companion' && !options.takeoverNew) {
      return {
        ok: true,
        message: `Track ${track.trackId} is bound to companion host "${track.assignment.host}" (gen ${track.assignment.generation}, ${track.connection}). Use companion CLI to pull/ack, or pass --new --preset <name> to hand over.`,
      }
    }

    // Case 3: Interactive pi or agy dispatch / handover
    if (!wantsHeadless && (effectiveHost === 'agy' || effectiveHost === 'pi')) {
      const kind = !track.assignment ? 'dispatch' : options.takeoverNew ? 'handover' : 'resume'
      return launchInteractiveMate({
        kind, trackId: track.trackId, workspace, runtime, access, config: cfg,
        ...(options.preset !== undefined && { preset: options.preset }),
        ...(options.host !== undefined && { host: options.host }),
        ...(options.model !== undefined && { model: options.model }),
        ...(options.thinking !== undefined && { thinking: options.thinking }),
        ...(options.effort !== undefined && { effort: options.effort }),
        ...(kind === 'handover' && { takeoverBasis: 'anchor open --new' }),
        ...(options.conversationId !== undefined && { conversationId: options.conversationId }),
        ...(options.dryRun !== undefined && { dryRun: options.dryRun }),
        ...(options.herdr !== undefined && { herdr: options.herdr }),
        ...(options.createAgyConversation !== undefined && { createAgyConversation: options.createAgyConversation }),
        ...(options.runLocal !== undefined && { runLocal: options.runLocal }),
      })
    }

    // Case 4: Headless Daemon Pi SDK dispatch / handover / resume via Seam 1 Wire
    const command = !track.assignment
      ? { verb: 'assignment.dispatch' as const, trackId: track.trackId, expectedGeneration: track.generation,
          ...(profile.preset && { preset: profile.preset }), ...(profile.model && { model: profile.model }),
          ...(profile.thinking && { thinking: profile.thinking }) }
      : options.takeoverNew
        ? { verb: 'assignment.handover' as const, trackId: track.trackId, mode: 'managed' as const,
            expectedGeneration: track.generation, takeoverBasis: 'anchor open --new',
            ...(profile.preset && { preset: profile.preset }), ...(profile.model && { model: profile.model }),
            ...(profile.thinking && { thinking: profile.thinking }) }
        : { verb: 'assignment.resume' as const, trackId: track.trackId, expectedGeneration: track.generation, basis: 'anchor open' }
    if (options.dryRun) {
      return { ok: true, mode: 'headless', host: 'pi', message: `Dry-run headless Track command: ${JSON.stringify(command)}` }
    }
    const reply = await call(access, { workspace, opId: randomUUID(), command })
    check(reply.state === 'committed', 'HOST_FAILURE', replyError(reply))
    return { ok: true, mode: 'headless', host: 'pi', message: `Track ${track.trackId} ${command.verb} committed.` }
  }

  // Firstmate interactive Pi launch
  const viewReply = await call(access, { workspace, command: { verb: 'view' } })
  check(viewReply.state === 'read', 'BAD_SNAPSHOT', replyError(viewReply))
  const view = parseView(viewReply.result)
  const lease = view.lease && typeof view.lease === 'object' && 'generation' in view.lease
    ? view.lease as { generation: number; reconnectRequired?: boolean }
    : undefined
  const takeoverGen = options.takeoverNew && lease ? lease.generation : undefined
  const profile = resolveRolePreset(cfg, 'firstmate', {
    ...(options.preset !== undefined && { preset: options.preset }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.thinking !== undefined && { thinking: options.thinking }),
  })
  const piArgs = ['-e', packageRoot]
  if (profile.model) piArgs.push('--model', profile.model)
  if (profile.thinking) piArgs.push('--thinking', profile.thinking)
  const launchEnv: Record<string, string> = {
    ANCHOR_RUNTIME: runtime,
    ANCHOR_WORKSPACE: workspace,
    ANCHOR_OPERATOR_FILE: operatorFile,
    ANCHOR_AUTOCONNECT: '1',
    ...(takeoverGen !== undefined && { ANCHOR_TAKEOVER: String(takeoverGen) }),
    ...(profile.piAgentDir && { PI_CODING_AGENT_DIR: profile.piAgentDir }),
    ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }),
  }
  if (options.dryRun) {
    return { ok: true, mode: 'interactive', host: 'pi', message: `pi ${piArgs.join(' ')}`, command: ['pi', ...piArgs] }
  }

  const herdr = options.herdr ?? createHerdrSurface(cfg.surface)
  if (herdr.enabled) {
    const opened = await herdr.openTab({
      workspaceLabel: 'firstmate',
      tabLabel: 'firstmate',
      cwd: workspace,
      command: ['pi', ...piArgs],
      env: launchEnv,
      focus: true,
    })
    if (opened.ok) {
      return {
        ok: true, mode: 'interactive', host: 'pi',
        herdr: { workspaceId: opened.workspaceId, tabId: opened.tabId, paneId: opened.paneId },
        message: `Opened Firstmate in Herdr workspace "firstmate" (tab ${opened.tabId}).`,
      }
    }
  }

  const res = options.runLocal
    ? options.runLocal('pi', piArgs, { cwd: workspace, env: { ...process.env, ...launchEnv } })
    : spawnSync('pi', piArgs, { cwd: workspace, stdio: 'inherit', env: { ...process.env, ...launchEnv } })
  if (res.error) throw res.error
  return { ok: true, mode: 'interactive', host: 'pi', message: `Pi Firstmate exited (code ${res.status ?? 0}).` }
}
