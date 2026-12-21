// North@3581870 projects/anchor/surface.md#branch — zero-model /branch session fork (zero ledger write, zero lease).
import { chmodSync, rmSync } from 'node:fs'
import { piPackagePath } from './config.js'
import { assertPrivateDir } from '../client/wire.js'
import { join } from 'node:path'
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import type { HerdrSurface } from './herdr.js'

export interface BranchResult {
  readonly ok: boolean
  readonly message: string
  readonly sessionFile?: string
  readonly openedInTab?: boolean
}
export function parseBranchArgs(raw: string): { topic: string; keepOriginal: boolean } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  let keepOriginal = false
  const words: string[] = []
  for (const t of tokens) {
    if (t === '--keep') { keepOriginal = true; continue }
    words.push(t)
  }
  return { topic: words.join(' ').trim(), keepOriginal }
}
export async function executeBranch(input: {
  readonly rawArgs: string
  readonly ctx: ExtensionCommandContext
  readonly workspaceRoot?: string
  readonly originStation?: string
  readonly herdr: HerdrSurface
}): Promise<BranchResult> {
  const { topic, keepOriginal } = parseBranchArgs(input.rawArgs)
  if (!topic) return { ok: false, message: 'Usage: /branch [--keep] <topic> (zero-model discussion fork)' }

  const branchEntries = input.ctx.sessionManager.getBranch()
  const userEntries = branchEntries.filter(e => e.type === 'message' && e.message.role === 'user')
  const lastUser = userEntries.at(-1)
  if (!lastUser) return { ok: false, message: 'Cannot /branch: no user turn in current session branch.' }

  const currentFile = input.ctx.sessionManager.getSessionFile()
  if (!currentFile) return { ok: false, message: 'Cannot /branch: current Pi session is in-memory (not persisted).' }

  const agentDir = process.env.PI_CODING_AGENT_DIR
  // Check before copying or trimming the source conversation.
  const pkg = input.herdr.enabled ? piPackagePath(agentDir) : undefined
  const root = assertPrivateDir(join(input.workspaceRoot ?? input.ctx.cwd, '.anchor'), 'UNSAFE_DIRECTORY', true)
  const sessions = assertPrivateDir(join(root, 'sessions'), 'UNSAFE_SESSION_DIRECTORY', true)
  const sessionsDir = assertPrivateDir(join(sessions, 'branches'), 'UNSAFE_SESSION_DIRECTORY', true)

  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const copy = SessionManager.open(currentFile, sessionsDir)
  // Retain the answer and tool results as well as the user turn that starts the tangent.
  const sessionFile = copy.createBranchedSession(branchEntries.at(-1)!.id)
  if (!sessionFile) return { ok: false, message: 'Failed to create branched session copy.' }

  const manual = `pi --session '${sessionFile.replaceAll("'", "'\\''")}'`
  chmodSync(sessionFile, 0o600)
  copy.appendSessionInfo(`branch: ${topic}`)
  copy.appendCustomEntry('anchor.focus', { topic })
  copy.appendCustomEntry('anchor.branch', {
    topic,
    originStation: input.originStation ?? null,
    originSession: input.ctx.sessionManager.getSessionId(),
    anchorEntryId: lastUser.id,
    createdAt: Date.now(),
  })
  copy.appendCustomMessageEntry(
    'anchor.branch',
    `Anchor /branch · Focus: ${topic}\nFree discussion branch (zero Track event, zero Firstmate lease, Context-Only origin pointer).`,
    true,
    { topic, originStation: input.originStation ?? null, authority: 'Context-Only' },
  )

  if (!keepOriginal && lastUser.parentId) {
    if (!input.herdr.enabled && (!input.ctx.hasUI || typeof input.ctx.ui.confirm !== 'function')) {
      rmSync(sessionFile, { force: true })
      return { ok: false, message: 'Trimming requires confirmation; retry with --keep.' }
    }
    if (!input.herdr.enabled) {
      const ok = await input.ctx.ui.confirm(
        'No terminal container enabled',
        `Herdr is disabled; trim current session and open the branch manually via \`${manual}\`?`,
      )
      if (!ok) {
        rmSync(sessionFile, { force: true })
        return { ok: false, message: 'Branch cancelled; temporary session copy removed.' }
      }
    }
    try {
      const trimmed = await input.ctx.navigateTree(lastUser.parentId, { summarize: false })
      if (trimmed.cancelled) {
        rmSync(sessionFile, { force: true })
        return { ok: false, message: 'Branch cancelled; temporary session copy removed.' }
      }
    } catch (error) {
      rmSync(sessionFile, { force: true })
      return { ok: false, message: `Branch trim failed (${String(error)}); temporary copy removed.` }
    }
  }

  if (pkg) {
    const opened = await input.herdr.openTab({
      workspaceLabel: input.originStation && input.originStation !== 'firstmate' ? input.originStation : `~${topic.slice(0, 28)}`,
      tabLabel: `branch: ${topic.slice(0, 28)}`,
      cwd: input.ctx.cwd,
      command: ['pi', '-e', pkg, '--session', sessionFile],
      env: { ANCHOR_ROLE: 'discussion', ANCHOR_AUTOCONNECT: '0', ANCHOR_OPERATOR_FILE: '', ANCHOR_AUTH_FILE: '',
        ANCHOR_TRACK: '', ANCHOR_GENERATION: '', ANCHOR_RESOURCE: '', ANCHOR_TAKEOVER: '',
        ...(agentDir && { PI_CODING_AGENT_DIR: agentDir }),
        ...(process.env.ANCHOR_RUNTIME && { ANCHOR_RUNTIME: process.env.ANCHOR_RUNTIME }),
        ...(process.env.ANCHOR_CONFIG_DIR && { ANCHOR_CONFIG_DIR: process.env.ANCHOR_CONFIG_DIR }) },
      display: `~${topic}`, focus: false,
    })
    if (opened.ok) {
      return {
        ok: true,
        sessionFile,
        openedInTab: true,
        message: `Branched "${topic}" into Herdr tab ${opened.tabId} (${sessionFile})`,
      }
    }
    return {
      ok: false,
      sessionFile,
      openedInTab: false,
      message: `Branch saved but Herdr failed (${opened.reason}). Open manually: ${manual}`,
    }
  }

  return {
    ok: true,
    sessionFile,
    openedInTab: false,
    message: `Branched "${topic}" → ${manual}`,
  }
}
