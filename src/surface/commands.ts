// North@3581870 projects/anchor/{architecture,lifecycle,logbook,message,wake,loop}.md — ergonomic flag-driven CLI parser.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decode, DriftLayer, DriftProduct, DriftStatus, Id, requireThat as check, TrackId, type Station } from '../wire/schema.js'
import { digest, readSecretFile } from '../client/wire.js'
import { ThinkingLevel } from './config.js'

const parseLayer = decode(DriftLayer)
const parseProduct = decode(DriftProduct)
const parseDriftStatus = decode(DriftStatus)
const parseThinking = decode(ThinkingLevel)
const parseId = decode(Id)

export interface ParsedCommand {
  readonly verb: string
  readonly fields: Record<string, unknown>
  readonly extraNote?: string
}

function parseReviewFlag(raw: string | undefined) {
  if (!raw || raw === 'none') return { _tag: 'None' }
  if (raw.startsWith('digested:')) return { _tag: 'Digested', lesson: raw.slice(9).trim() }
  if (raw.startsWith('drifts:')) {
    const ids = raw.slice(7).split(',').map(s => s.trim()).filter(Boolean)
    check(ids.length > 0, 'INVALID_FIELDS', '--review drifts:id1,id2 requires at least one id')
    return { _tag: 'Drifts', ids }
  }
  if (raw.startsWith('skipped:')) return { _tag: 'Skipped', userBasis: raw.slice(8).trim() }
  return { _tag: 'Digested', lesson: raw }
}
function parseStationFlag(raw: string): Station {
  if (raw === 'firstmate') return { _tag: 'Firstmate' }
  if (raw.startsWith('mate:')) return { _tag: 'Mate', trackId: TrackId.make(parseId(raw.slice(5))) }
  check(false, 'INVALID_FIELDS', 'Expected firstmate or mate:<trackId>')
}
function parseIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  check(Number.isSafeInteger(n) && n >= 0, 'INVALID_FIELDS', `${name} must be a non-negative integer`)
  return n
}
function provisionKey(runtime: string, trackId: string, explicitPath?: string): { keyFile: string; claim: string } {
  parseId(trackId)
  const dir = join(runtime, 'keys')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const keyFile = explicitPath ? resolve(explicitPath) : join(dir, `${trackId}-${Date.now()}.key`)
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  return { keyFile, claim: digest(readSecretFile(keyFile)) }
}
function workspaceUuid(workspaceRoot: string): string | undefined {
  const file = join(workspaceRoot, '.anchor', 'config.json')
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { workspace?: unknown }
    return typeof parsed.workspace === 'string' ? parsed.workspace : undefined
  } catch { return undefined }
}

const FLAG_SPECS = {
  workspace: { type: 'string' as const, short: 'w' },
  op: { type: 'string' as const },
  pretty: { type: 'boolean' as const, short: 'p' },
  json: { type: 'boolean' as const },
  tui: { type: 'boolean' as const, short: 'i' },
  operator: { type: 'boolean' as const },
  help: { type: 'boolean' as const, short: 'h' },
  new: { type: 'boolean' as const, short: 'n' },
  'dry-run': { type: 'boolean' as const },
  track: { type: 'string' as const },
  title: { type: 'string' as const },
  lifetime: { type: 'string' as const },
  status: { type: 'string' as const },
  reason: { type: 'string' as const },
  summary: { type: 'string' as const },
  evidence: { type: 'string' as const },
  coverage: { type: 'string' as const },
  cleanup: { type: 'string' as const },
  review: { type: 'string' as const },
  'transfer-to': { type: 'string' as const },
  'transfer-where': { type: 'string' as const },
  host: { type: 'string' as const },
  model: { type: 'string' as const },
  preset: { type: 'string' as const },
  thinking: { type: 'string' as const },
  effort: { type: 'string' as const },
  tools: { type: 'string' as const },
  'pi-agent-dir': { type: 'string' as const },
  conversation: { type: 'string' as const },
  interactive: { type: 'boolean' as const },
  headless: { type: 'boolean' as const },
  claim: { type: 'string' as const },
  'key-file': { type: 'string' as const },
  'expected-gen': { type: 'string' as const },
  managed: { type: 'boolean' as const },
  basis: { type: 'string' as const },
  echo: { type: 'string' as const },
  handle: { type: 'string' as const },
  message: { type: 'string' as const, short: 'm' },
  'waiting-for': { type: 'string' as const },
  next: { type: 'string' as const },
  kind: { type: 'string' as const },
  target: { type: 'string' as const },
  option: { type: 'string' as const, multiple: true },
  replace: { type: 'string' as const },
  'replace-reason': { type: 'string' as const },
  resolution: { type: 'string' as const },
  report: { type: 'string' as const },
  outcome: { type: 'string' as const },
  'user-basis': { type: 'string' as const },
  origin: { type: 'string' as const },
  corrects: { type: 'string' as const },
  text: { type: 'string' as const },
  form: { type: 'string' as const },
  quote: { type: 'string' as const },
  'quote-origin': { type: 'string' as const },
  mode: { type: 'string' as const },
  id: { type: 'string' as const },
  weight: { type: 'string' as const },
  inferred: { type: 'boolean' as const },
  supersedes: { type: 'string' as const },
  action: { type: 'string' as const },
  work: { type: 'string' as const },
  conditions: { type: 'string' as const },
  validity: { type: 'string' as const },
  'only-gen': { type: 'string' as const },
  expected: { type: 'string' as const },
  actual: { type: 'string' as const },
  epistemic: { type: 'string' as const },
  layer: { type: 'string' as const },
  product: { type: 'string' as const },
  note: { type: 'string' as const },
  name: { type: 'string' as const },
  nudge: { type: 'string' as const },
  returns: { type: 'string' as const },
  terminal: { type: 'string' as const },
  'herdr-session': { type: 'string' as const },
  'no-herdr': { type: 'boolean' as const },
  'workspace-id': { type: 'string' as const },
} as const

export function parseCliArgs(argv: readonly string[]) {
  return parseArgs({ args: [...argv], allowPositionals: true, options: FLAG_SPECS })
}
export type CliValues = ReturnType<typeof parseCliArgs>['values']

export function buildFlagCommand(
  positionals: readonly string[],
  v: CliValues,
  ctx: { runtime: string; workspaceRoot: string },
): ParsedCommand | undefined {
  const [g, a, b, c] = positionals
  const driver = { ...(v.headless && { launchMode: 'headless' }), ...(v.interactive && { launchMode: 'interactive' }),
    ...(v.effort && { effort: v.effort }), ...(v.conversation && { conversation: v.conversation }) }
  if (!g) return undefined
  // Short aliases: dispatch/attach/handover/confirm/resume/suspend/revoke/cleanup
  if (g === 'dispatch') return buildFlagCommand(['assignment', 'dispatch', ...positionals.slice(1)], v, ctx)
  if (g === 'attach') return buildFlagCommand(['assignment', 'attach', ...positionals.slice(1)], v, ctx)
  if (g === 'handover') return buildFlagCommand(['assignment', 'handover', ...positionals.slice(1)], v, ctx)
  if (g === 'confirm') return buildFlagCommand(['assignment', 'confirm', ...positionals.slice(1)], v, ctx)
  if (g === 'resume') return buildFlagCommand(['assignment', 'resume', ...positionals.slice(1)], v, ctx)
  if (g === 'suspend') return buildFlagCommand(['assignment', 'suspend', ...positionals.slice(1)], v, ctx)
  if (g === 'revoke') return buildFlagCommand(['assignment', 'revoke', ...positionals.slice(1)], v, ctx)
  if (g === 'cleanup') return buildFlagCommand(['assignment', 'cleanup', ...positionals.slice(1)], v, ctx)

  const req = (val: string | undefined, label: string) => {
    check(val && val.trim().length > 0, 'INVALID_FIELDS', `Missing required ${label}`)
    return val
  }

  // Single-word read/write commands (history with no positional defers to stdin-JSON if piped)
  if (g === 'history' && (a || v.track)) return { verb: 'history', fields: { trackId: a ?? v.track } }
  if (g === 'view' || g === 'identity' || g === 'endpoint') return { verb: g, fields: {} }
  if (g === 'report' && (a || v.message)) {
    const trackId = req(a ?? v.track, '<trackId>')
    return {
      verb: 'report',
      fields: {
        trackId,
        report: {
          message: req(v.message, '--message'),
          evidence: req(v.evidence, '--evidence'),
          ...(v['waiting-for'] && { waitingFor: v['waiting-for'] }),
          ...(v.next && { next: v.next }), ...(v.coverage && { coverage: JSON.parse(v.coverage) }),
        },
      },
    }
  }
  if (g === 'return' && (a || v.report || v.message)) {
    return {
      verb: 'return',
      fields: {
        trackId: req(a ?? v.track, '<trackId>'),
        reportEventId: req(v.report, '--report <eventId>'),
        message: req(v.message, '--message'),
        ...(v.target && { target: v.target }),
      },
    }
  }
  if (g === 'accept' && (a || b || v.outcome)) {
    return {
      verb: 'accept',
      fields: {
        trackId: req(a ?? v.track, '<trackId>'),
        returnId: req(b, '<returnId>'),
        judgment: {
          outcome: req(v.outcome, '--outcome accepted|rejected'),
          reason: req(v.reason, '--reason'),
          userBasis: req(v['user-basis'], '--user-basis'),
          origin: req(v.origin, '--origin'),
        },
        ...(v.corrects && { corrects: v.corrects }),
      },
    }
  }
  if (g === 'tell' && (a || v.text)) {
    return {
      verb: 'tell',
      fields: {
        trackId: req(a ?? v.track, '<trackId>'),
        mode: v.mode ?? 'queue',
        envelope: {
          agentContent: { form: v.form ?? 'Fact', text: req(v.text, '--text') },
          ...(v.quote && { quotedUser: v.quote }),
          ...(v['quote-origin'] && { quotedOrigin: v['quote-origin'] }),
        },
      },
    }
  }

  // Two-word commands
  const verb = a ? `${g}.${a}` : g
  switch (verb) {
    case 'operation.get':
      if (!b) return undefined
      return { verb, fields: { id: b } }
    case 'retire.preview':
      if (!b) return undefined
      return { verb, fields: { trackId: b } }
    case 'track.open':
      if (!b && !v.title) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          title: req(v.title, '--title'),
          lifetime: v.lifetime ?? 'one_shot',
          status: v.status ?? 'active',
        },
      }
    case 'track.status':
      if (!b && !v.status) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          status: req(c ?? v.status, '<active|parked|done>'),
          reason: v.reason ?? `Status changed to ${c ?? v.status}`,
        },
      }
    case 'track.lifetime':
      if (!b && !v.lifetime) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          lifetime: req(c ?? v.lifetime, '<one_shot|standing>'),
          reason: v.reason ?? `Lifetime changed to ${c ?? v.lifetime}`,
        },
      }
    case 'track.retire':
      if (!b && !v.reason) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          reason: req(v.reason, '--reason'),
          review: parseReviewFlag(v.review),
          remaining: v['transfer-to']
            ? { _tag: 'Transferred', to: parseStationFlag(v['transfer-to']), location: req(v['transfer-where'], '--transfer-where') }
            : { _tag: 'NoneRemaining' },
        },
      }
    case 'phase.close':
      if (!b && !v.summary) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          summary: req(v.summary, '--summary'),
          evidence: req(v.evidence, '--evidence'),
          cleanup: v.cleanup ?? 'clean',
          review: parseReviewFlag(v.review),
        },
      }
    case 'session.get': case 'session.set':
      if (!b && !v.track) return undefined
      return { verb, fields: { trackId: b ?? v.track, ...(a === 'set' && { conversation: req(v.conversation, '--conversation') }) } }
    case 'workspace.get': return { verb, fields: {} }
    case 'workspace.set':
      if (!v.returns && !v.nudge) return undefined
      return { verb, fields: { ...(v.returns && { returns: v.returns }), ...(v.nudge && { nudge: v.nudge }) } }
    case 'assignment.dispatch':
      if (!b && !v.track && !v.preset && !v.model) return undefined
      return {
        verb,
        fields: {
          ...driver, trackId: req(b ?? v.track, '<trackId>'),
          ...(v.preset && { preset: v.preset }),
          ...(v.host && { host: v.host }),
          ...(v.model && { model: v.model }),
          ...(v.thinking && { thinking: parseThinking(v.thinking) }),
          ...(v['expected-gen'] !== undefined && { expectedGeneration: parseIntFlag(v['expected-gen'], '--expected-gen') }),
        },
      }
    case 'assignment.attach': {
      if (!b && !v.host && !v.model) return undefined
      const trackId = req(b ?? v.track, '<trackId>')
      const provisioned = v.claim ? undefined : provisionKey(ctx.runtime, trackId, v['key-file'])
      const claim = v.claim ?? provisioned!.claim
      return {
        verb,
        fields: {
          trackId,
          host: req(v.host, '--host'),
          model: req(v.model, '--model'),
          claim,
          expectedGeneration: parseIntFlag(v['expected-gen'], '--expected-gen') ?? 0,
          ...(v.preset && { preset: v.preset }),
          ...(v.thinking && { thinking: parseThinking(v.thinking) }),
        },
        ...(provisioned && {
          extraNote: `Companion key saved (0600): ${provisioned.keyFile}\nBind from companion session with:\n  ANCHOR_RUNTIME=${ctx.runtime} ANCHOR_WORKSPACE=${ctx.workspaceRoot} ANCHOR_AUTH_FILE=${provisioned.keyFile} anchor confirm --echo '<echo-json>' --handle '<session-ref>'`,
        }),
      }
    }
    case 'assignment.handover': {
      if (!b && !v.basis) return undefined
      const trackId = req(b ?? v.track, '<trackId>')
      const expectedGeneration = parseIntFlag(v['expected-gen'], '--expected-gen') ?? 1
      const takeoverBasis = req(v.basis, '--basis')
      if (v.managed || v.headless || v.interactive || (!v.claim && !v['key-file'] && (!v.host || v.host === 'pi' || v.host === 'agy'))) {
        return {
          verb,
          fields: {
            ...driver, trackId, mode: 'managed', expectedGeneration, takeoverBasis,
            ...(v.preset && { preset: v.preset }), ...(v.host && { host: v.host }),
            ...(v.model && { model: v.model }), ...(v.thinking && { thinking: parseThinking(v.thinking) }),
          },
        }
      }
      const provisioned = v.claim ? undefined : provisionKey(ctx.runtime, trackId, v['key-file'])
      return {
        verb,
        fields: {
          trackId,
          host: req(v.host, '--host'),
          model: req(v.model, '--model'),
          claim: v.claim ?? provisioned!.claim,
          expectedGeneration,
          takeoverBasis,
          ...(v.preset && { preset: v.preset }),
          ...(v.thinking && { thinking: parseThinking(v.thinking) }),
        },
        ...(provisioned && { extraNote: `Companion handover key saved (0600): ${provisioned.keyFile}` }),
      }
    }
    case 'assignment.confirm':
      if (!v.echo && !v.handle) return undefined
      return {
        verb,
        fields: {
          echo: JSON.parse(req(v.echo, '--echo <json>')),
          resumeHandle: req(v.handle, '--handle <session-ref>'),
        },
      }
    case 'assignment.resume':
      if (!b && !v.basis && !v.track) return undefined
      check(!v.preset && !v.host && !v.model && !v.thinking, 'PRESET_CONFLICT', 'Use handover for a different profile')
      return {
        verb,
        fields: {
          ...driver, trackId: req(b ?? v.track, '<trackId>'),
          expectedGeneration: parseIntFlag(v['expected-gen'], '--expected-gen') ?? 1,
          basis: v.basis ?? 'Explicit resume',
        },
      }
    case 'assignment.suspend':
      if (!b && !v.track) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          expectedGeneration: parseIntFlag(v['expected-gen'], '--expected-gen') ?? 1,
        },
      }
    case 'assignment.revoke':
      if (!b && !v.reason) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          expectedGeneration: parseIntFlag(v['expected-gen'], '--expected-gen') ?? 1,
          reason: req(v.reason, '--reason'),
        },
      }
    case 'assignment.cleanup':
      if (!b || !c) return undefined
      return { verb, fields: { trackId: b, resourceId: c } }
    case 'pending.open': {
      if (!b && !v.message) return undefined
      const kind = v.kind ?? (v.option?.length ? 'decision' : 'blocked')
      const question = kind === 'decision'
        ? {
            kind: 'decision', target: 'user', message: req(v.message, '--message'),
            basis: req(v.basis, '--basis'),
            options: (v.option ?? []).map(raw => {
              const [choice, cost] = raw.split('::')
              return { choice: req(choice?.trim(), '--option "choice::cost"'), cost: req(cost?.trim(), '--option "choice::cost"') }
            }),
          }
        : {
            kind: 'blocked', target: v.target ?? 'firstmate', message: req(v.message, '--message'),
            ...(v.evidence && { evidence: v.evidence }),
          }
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          question,
          ...(v.replace && { replace: { pendingId: v.replace, reason: req(v['replace-reason'], '--replace-reason') } }),
        },
      }
    }
    case 'pending.resolve':
      if (!b && !v.resolution) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          pendingId: req(c, '<pendingId>'),
          resolution: req(v.resolution, '--resolution'),
        },
      }
    case 'decision.list':
    case 'approval.list':
      if (!b) return undefined
      return { verb, fields: { trackId: b } }
    case 'decision.record':
      if (!b && !v.id && !v.message) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          decision: {
            decisionId: req(v.id, '--id'),
            message: req(v.message, '--message'),
            weight: v.weight ?? 'light',
            basis: req(v.basis, '--basis'),
            origin: req(v.origin, '--origin'),
            inferred: Boolean(v.inferred),
            ...(v.supersedes && { supersedes: v.supersedes }),
          },
        },
      }
    case 'approval.grant':
      if (!b && !v.id && !v.action) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          approval: {
            approvalId: req(v.id, '--id'),
            action: req(v.action, '--action'),
            work: req(v.work, '--work'),
            conditions: req(v.conditions, '--conditions'),
            validity: req(v.validity, '--validity'),
            userQuote: req(v.quote, '--quote'),
            origin: req(v.origin, '--origin'),
            ...(v['only-gen'] !== undefined && { onlyGeneration: parseIntFlag(v['only-gen'], '--only-gen') }),
          },
        },
      }
    case 'approval.revoke':
      if (!b || !c) return undefined
      return { verb, fields: { trackId: b, approvalId: c, origin: req(v.origin, '--origin'), reason: req(v.reason, '--reason') } }
    case 'drift.list':
      if (!b && !v.track) return undefined
      return { verb, fields: { trackId: b ?? v.track } }
    case 'drift.record':
      if (!b && !v.id && !v.expected) return undefined
      return {
        verb,
        fields: {
          trackId: req(b ?? v.track, '<trackId>'),
          drift: {
            driftId: req(v.id, '--id'),
            expected: req(v.expected, '--expected'),
            actual: req(v.actual, '--actual'),
            evidence: req(v.evidence, '--evidence'),
            epistemic: v.epistemic ?? 'Fact',
            ...(v.layer && { layer: parseLayer(v.layer) }),
            ...(v.product && { product: parseProduct(v.product) }),
          },
        },
      }
    case 'drift.status': {
      const st = positionals[4] ?? v.status
      if (!b || !c || !st) return undefined
      return {
        verb,
        fields: {
          trackId: b, driftId: c, status: parseDriftStatus(st),
          evidence: req(v.evidence, '--evidence'), ...(v.note && { note: v.note }),
        },
      }
    }
    case 'mailbox.pull':
      return { verb, fields: {} }
    case 'mailbox.ack': {
      const ids = positionals.slice(2)
      if (!ids.length) return undefined
      return { verb, fields: { items: ids } }
    }
    case 'mailbox.review':
      if (!b) return undefined
      return { verb, fields: { batchId: b } }
    case 'mailbox.retry':
      if (!b) return undefined
      return { verb, fields: { batchId: b, basis: req(v.basis, '--basis') } }
    case 'notice.emit':
      if (!v.id && !v.summary) return undefined
      return {
        verb,
        fields: {
          notice: {
            noticeId: req(v.id, '--id'),
            workspace: req(v['workspace-id'] ?? workspaceUuid(ctx.workspaceRoot), '--workspace-id (or initialized workspace)'),
            ...(v.track && { trackId: v.track }),
            kind: req(v.kind, '--kind'),
            summary: req(v.summary, '--summary'),
            evidence: req(v.evidence, '--evidence'),
          },
        },
      }
    case 'notice.ack':
      if (!b) return undefined
      return { verb, fields: { noticeId: b } }
    default:
      return undefined
  }
}
