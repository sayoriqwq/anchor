// North@3581870 projects/anchor/surface.md#branch — zero-model /branch session fork (zero ledger write, zero lease).
import { mkdirSync, rmSync } from 'node:fs'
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

  const sessionsDir = join(input.workspaceRoot ?? input.ctx.cwd, '.anchor', 'sessions', 'branches')
  mkdirSync(sessionsDir, { mode: 0o700, recursive: true })

  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const copy = SessionManager.open(currentFile, sessionsDir)
  const sessionFile = copy.createBranchedSession(lastUser.id)
  if (!sessionFile) return { ok: false, message: 'Failed to create branched session copy.' }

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
    if (!input.herdr.enabled && input.ctx.hasUI && typeof input.ctx.ui.confirm === 'function') {
      const ok = await input.ctx.ui.confirm(
        'No terminal container enabled',
        `Herdr is disabled; trim current session and open the branch manually via \`pi --session ${sessionFile}\`?`,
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

  if (input.herdr.enabled) {
    const opened = await input.herdr.openTab({
      workspaceLabel: 'branch',
      tabLabel: `branch: ${topic.slice(0, 28)}`,
      cwd: input.ctx.cwd,
      command: ['pi', '--session', sessionFile],
      focus: true,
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
      ok: true,
      sessionFile,
      openedInTab: false,
      message: `Branched "${topic}" (Herdr tab unavailable: ${opened.reason}). Open manually: pi --session ${sessionFile}`,
    }
  }

  return {
    ok: true,
    sessionFile,
    openedInTab: false,
    message: `Branched "${topic}" → pi --session ${sessionFile}`,
  }
}
