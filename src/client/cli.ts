import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as S from 'effect/Schema'
import { decode, fault, Fault, Read, requireThat as check, StatusResult, type Response } from '../wire/schema.js'
import { start } from './start.js'
import { formatViewLines } from './view.js'
import { call, digest, readSecretFile, status, watch, type Access } from './wire.js'
import { buildFlagCommand, parseCliArgs, type CliValues } from '../surface/commands.js'
import {
  AgyEffortLevel, configFile, findInitializedWorkspace, HostKind, LaunchMode, loadGlobalConfig,
  registerWorkspaceInConfig, resolveRuntimeSocket, resolveWorkspaceAddress,
  saveGlobalConfig, ThinkingLevel, ToolProfile,
} from '../surface/config.js'
import { createHerdrSurface } from '../surface/herdr.js'
import { openStation } from '../surface/launch.js'
import { checkResume, inspectTrack } from '../surface/mate.js'
import { navigateStation, runStandaloneOverlay } from '../surface/overlay.js'

const isRead = S.is(Read)
const isBlocked = S.is(S.Struct({ status: S.Literal('blocked') }))
const parseStatus = decode(StatusResult)
const parseHost = decode(HostKind)
const parseLaunchMode = decode(LaunchMode)
const parseThinking = decode(ThinkingLevel)
const parseEffort = decode(AgyEffortLevel)
const parseToolProfile = decode(ToolProfile)

function print(response: Response, opts: { pretty?: boolean; verb?: string; rawJson?: boolean; note?: string } = {}) {
  if (response.state === 'unknown' || response.state === 'rejected') process.exitCode = 1
  if (response.state === 'committed' && (isBlocked(response.result) ||
    (response.result as { followUp?: { status?: string } } | null)?.followUp?.status === 'repair')) process.exitCode = 2
  if (opts.pretty && response.state === 'read' && opts.verb === 'view') {
    console.log(formatViewLines(response.result).join('\n'))
    return
  }
  if (!opts.rawJson && opts.pretty && (response.state === 'read' || response.state === 'committed')) {
    console.log(JSON.stringify(response.result, null, 2))
    if (opts.note) console.log(`\n${opts.note}`)
    return
  }
  console.log(JSON.stringify(response))
  if (opts.note && !opts.rawJson) console.error(opts.note)
}
function helpText(path: readonly string[] = []) {
  const hints: Record<string, string> = {
    init: '[ROOT] [--name NAME] [--nudge on|urgent-only|off] [--returns user|firstmate] [--no-herdr|--herdr-session NAME]',
    view: '[--pretty|--tui]', watch: '[--pretty]', history: '[trackId]',
    'operation get': '<operationId>', 'retire preview': '<trackId>',
    'track status': '<trackId> active|parked|done [--reason TEXT]',
    'track lifetime': '<trackId> one_shot|standing [--reason TEXT]',
    'track retire': '<trackId> --reason TEXT [--review REVIEW] [--transfer-to STATION --transfer-where LOCATION]',
    'decision list': '<trackId>', 'decision record': '<trackId> --id ID -m TEXT --basis TEXT --origin TEXT [--weight heavy|light] [--inferred] [--supersedes ID]',
    'approval list': '<trackId>', 'approval revoke': '<trackId> <approvalId> --origin TEXT --reason TEXT',
    'approval grant': '<trackId> --id ID --action TEXT --work TEXT --conditions TEXT --validity TEXT --quote TEXT --origin TEXT [--only-gen N]',
    'drift list': '[trackId]', 'drift status': '<trackId> <driftId> open|verified|recurred|retired --evidence TEXT [--note TEXT]',
    'drift record': '<trackId> --id ID --expected TEXT --actual TEXT --evidence TEXT [--epistemic Fact|Inference] [--layer LAYER] [--product PRODUCT]',
    'notice emit': '--id ID --kind KIND --summary TEXT --evidence TEXT [--track ID] [--workspace-id ID]',
    'notice ack': '<noticeId>', 'config preset set': '<name> --model MODEL [--host pi|agy] [--mode interactive|headless] [--thinking LEVEL|--effort LEVEL] [--tools PROFILE] [--pi-agent-dir DIR]',
    'config preset rm': '<name>', 'config surface set': '--terminal none|herdr [--herdr-session NAME]',
    'config role set': 'firstmate|mate PRESET', 'config network': 'on|off', daemon: 'start|status|stop',
    report: '<trackId> -m TEXT --evidence TEXT [--waiting-for TEXT] [--next TEXT] [--coverage JSON-array]',
    return: '<trackId> --report EVENT -m TEXT [--target user|firstmate]',
    'mailbox pull': '(read only, no implicit ACK)', 'mailbox ack': '<itemId...> (all IDs after reading the full batch)',
    'mailbox review': '<batchId>', 'mailbox retry': '<batchId> --basis TEXT',
    'session set': '<trackId> --conversation ID (current AGY Mate only)', 'session get': '<trackId>',
    'workspace set': '[--nudge on|urgent-only|off] [--returns user|firstmate] (operator only)',
    'workspace get': '(current workspace preferences)',
    'track open': '<trackId> --title TEXT [--status active|parked] [--lifetime one_shot|standing]',
    'phase close': '<trackId> --summary TEXT --evidence TEXT [--cleanup TEXT] [--review REVIEW]',
    tell: '<trackId> --text TEXT [--mode queue|steer] [--form Fact|Inference|Proposal] [--quote TEXT --quote-origin TEXT]',
    accept: '<trackId> <returnId> --outcome accepted|rejected --reason TEXT --user-basis TEXT --origin TEXT',
    attach: '<trackId> --host HOST --model MODEL [--key-file FILE] [--expected-gen N]',
    confirm: '--echo JSON --handle SESSION (from the invited session only)',
    suspend: '<trackId> [--expected-gen N]', revoke: '<trackId> --reason TEXT [--expected-gen N]',
    cleanup: '<trackId> <resourceId>',
    open: '[ROOT|@name] [--track ID] [-n] [--preset P] [--thinking LEVEL|--effort LEVEL] [--dry-run]',
    'pending open': '<trackId> --kind blocked|decision --target user|firstmate -m TEXT [--evidence TEXT]',
    'pending resolve': '<trackId> <pendingId> --resolution TEXT',
    dispatch: '<trackId> [--preset P] [--thinking LEVEL|--effort LEVEL] [--interactive|--headless] [--expected-gen N] [--dry-run]',
    resume: '<trackId> --expected-gen N --basis TEXT [--conversation ID]',
    handover: '<trackId> --expected-gen N --basis TEXT [--preset P|--host NAME --model MODEL --claim HASH] [--thinking LEVEL|--effort LEVEL]',
  }
  const key = path.join(' ').replace(/^assignment /, '')
  if (key) {
    const children = Object.keys(hints).filter(k => k.startsWith(`${key} `)).map(k => k.slice(key.length + 1))
    const read = Read.members.some(m => m.fields.verb.literal === key.replaceAll(' ', '.'))
    return `Usage: anchor ${path.join(' ')} ${hints[key] ?? (children.join('|') || '[options]')} [-w ROOT] [--json]${read ? '' : ' [--op ID]'}`
  }
  return [
    'Anchor — Local human-attention & responsibility control plane',
    '',
    'Daily commands (zero env vars needed in an initialized workspace):',
    '  anchor [open] [ROOT|@name] [-n|--new] [--track ID] [--preset P] [--host pi|agy] [--model M] [--thinking L|--effort E]',
    '  anchor init [DIR] [--name NAME] [--nudge on|urgent-only|off] [--returns user|firstmate] [--herdr-session S|--no-herdr]',
    '  anchor view [--tui|-i] [--pretty|-p] [--json]      anchor watch [--pretty|-p]',
    '  anchor track open|status|lifetime|retire ...       anchor phase close <trackId> ...',
    '  anchor dispatch|handover|resume <trackId> [--preset P] [--host pi|agy] [--model M] [--thinking|--effort] [--interactive|--headless]',
    '  anchor attach|confirm|suspend|revoke|cleanup ...   anchor session set|get <trackId> [--conversation ID]',
    '  anchor report|pending|return|accept|tell ...       anchor decision|approval|drift ...',
    '  anchor mailbox pull|ack|review|retry ...           anchor notice emit|ack ...',
    '  anchor history [trackId]                           anchor daemon start|status|stop',
    '  anchor config show|preset|role|surface|network|workspace',
    '  anchor workspace get|set [--nudge on|urgent-only|off] [--returns user|firstmate]',
    '  anchor doctor [--json]                             anchor key',
    '',
    'Machine/Wire mode (backward compatible):',
    '  ANCHOR_RUNTIME=DIR ANCHOR_AUTH_FILE=KEY anchor -w ROOT [--op ID] GROUP VERB < fields.json',
  ].join('\n')
}
async function handleConfig(args: readonly string[], v: CliValues) {
  const [sub, action, target] = args
  const cfg = loadGlobalConfig()
  if (!sub || sub === 'show') {
    console.log(JSON.stringify({ file: configFile(), config: cfg }, null, 2))
    return
  }
  if (sub === 'workspace' && action === 'list') {
    console.log(JSON.stringify(cfg.workspaces, null, 2))
    return
  }
  if (sub === 'preset' && action === 'set') {
    check(target && v.model, 'INVALID_FIELDS', 'Usage: anchor config preset set <name> [--host pi|agy] --model <model> [--mode interactive|headless] [--thinking ...] [--effort ...] [--tools ...] [--pi-agent-dir ...]')
    const host = v.host ? parseHost(v.host) : 'pi'
    const mode = v.mode ? parseLaunchMode(v.mode) : undefined
    check(!(host === 'agy' && mode === 'headless'), 'INVALID_FIELDS', 'agy host supports interactive mode only')
    const preset = {
      host,
      model: v.model,
      ...(mode !== undefined ? { mode } : host === 'agy' && { mode: 'interactive' as const }),
      ...(v.thinking && { thinking: parseThinking(v.thinking) }),
      ...(v.effort && { effort: parseEffort(v.effort) }),
      ...(v.tools && { tools: parseToolProfile(v.tools) }),
      ...(v['pi-agent-dir'] && { piAgentDir: resolve(v['pi-agent-dir']) }),
    }
    const next = { ...cfg, presets: { ...cfg.presets, [target]: preset } }
    const file = saveGlobalConfig(next)
    console.log(JSON.stringify({ saved: file, preset: target, config: preset }))
    return
  }
  if (sub === 'preset' && (action === 'rm' || action === 'remove')) {
    check(target, 'INVALID_FIELDS', 'Usage: anchor config preset rm <name>')
    const { [target]: _, ...rest } = cfg.presets
    const file = saveGlobalConfig({ ...cfg, presets: rest })
    console.log(JSON.stringify({ saved: file, removed: target }))
    return
  }
  if (sub === 'role' && action === 'set') {
    const preset = args[3]
    check((target === 'firstmate' || target === 'mate') && preset && cfg.presets[preset], 'PRESET_REQUIRED',
      'Usage: anchor config role set <firstmate|mate> <existing-preset>')
    const file = saveGlobalConfig({ ...cfg, roles: { ...cfg.roles, [target]: preset } })
    console.log(JSON.stringify({ saved: file, role: target, preset }))
    return
  }
  if (sub === 'surface' && action === 'set') {
    const terminal = v['no-herdr'] ? 'none' : (v.terminal ?? (v['herdr-session'] ? 'herdr' : cfg.surface.terminal))
    check(terminal === 'none' || terminal === 'herdr', 'INVALID_FIELDS', '--terminal must be none or herdr')
    const surface = terminal === 'herdr'
      ? { terminal: 'herdr' as const, ...(v['herdr-session'] && { herdrSession: v['herdr-session'] }) }
      : { terminal: 'none' as const }
    const file = saveGlobalConfig({ ...cfg, surface })
    console.log(JSON.stringify({ saved: file, surface }))
    return
  }
  if (sub === 'network' && (action === 'on' || action === 'off')) {
    const allowModelNetwork = action === 'on'
    const file = saveGlobalConfig({ ...cfg, allowModelNetwork })
    console.log(JSON.stringify({ saved: file, allowModelNetwork }))
    return
  }
  throw fault('INVALID_FIELDS', 'Unknown config subcommand. Run `anchor --help`.')
}
async function handleDoctor(jsonMode: boolean) {
  const { runtime, socketPath, explicit } = resolveRuntimeSocket()
  const cfg = loadGlobalConfig()
  const cwdWorkspace = findInitializedWorkspace()
  let daemon: unknown = { running: false }
  try {
    const st = await status(socketPath)
    if (st.state === 'read') daemon = { running: true, ...parseStatus(st.result) }
  } catch (e) { daemon = { running: false, reason: String(e) } }
  const herdr = await createHerdrSurface(cfg.surface).status()
  const report = {
    node: process.version,
    runtime: { dir: runtime, explicit, exists: existsSync(runtime), socketExists: existsSync(socketPath) },
    config: { file: configFile(), exists: existsSync(configFile()), presets: Object.keys(cfg.presets), roles: cfg.roles,
      allowModelNetwork: cfg.allowModelNetwork ?? false, interactivePolicy: cfg.allowModelNetwork === false ? 'disabled' : 'configured-host', surface: cfg.surface },
    daemon,
    herdr,
    workspace: { discovered: cwdWorkspace ?? null, registered: Object.keys(cfg.workspaces).length },
  }
  if (jsonMode) console.log(JSON.stringify(report, null, 2))
  else {
    console.log([
      `Anchor Doctor · Node ${report.node}`,
      `  Runtime   : ${runtime} (${report.runtime.exists ? 'present' : 'not created'}${explicit ? ', explicit' : ', default'})`,
      `  Daemon    : ${(daemon as { running: boolean; pid?: number }).running ? `running (pid ${(daemon as { pid?: number }).pid})` : 'stopped'}`,
      `  Config    : ${configFile()} (${report.config.presets.length} preset(s), terminal=${cfg.surface.terminal})`,
      `  Herdr     : ${herdr.enabled ? (herdr.available ? `available (${herdr.socket ?? 'socket'})` : `unavailable (${herdr.reason})`) : 'disabled (zero probe)'}`,
      `  Workspace : ${cwdWorkspace ?? '(not inside an initialized .anchor workspace)'}`,
    ].join('\n'))
  }
}
async function handleInit(args: readonly string[], v: CliValues) {
  const dir = resolve(args[0] ?? process.cwd())
  const name = v.name ?? (basename(dir).replace(/[^a-zA-Z0-9_.:-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '') || 'workspace')
  const { runtime, socketPath, explicit } = resolveRuntimeSocket()
  await start(runtime)
  const opFile = process.env.ANCHOR_AUTH_FILE ?? join(runtime, 'operator.key')
  const access: Access = { socketPath, secret: readSecretFile(opFile, 'INSECURE_OPERATOR_KEY', 'INVALID_OPERATOR_KEY') }
  const res = await call(access, {
    workspace: dir,
    opId: v.op ?? randomUUID(),
    command: {
      verb: 'workspace.init',
      name,
      ...(v.nudge && { nudge: v.nudge }),
      ...(v.returns && { returns: v.returns }),
    },
  })
  if (res.state === 'committed') {
    if (!explicit || process.env.ANCHOR_CONFIG_DIR) {
      registerWorkspaceInConfig(name, dir)
      if (v['herdr-session'] || v['no-herdr']) {
        const cfg = loadGlobalConfig()
        saveGlobalConfig({
          ...cfg,
          surface: v['no-herdr'] ? { terminal: 'none' } : { terminal: 'herdr', ...(v['herdr-session'] && { herdrSession: v['herdr-session'] }) },
        })
      }
    }
  }
  print(res, { rawJson: Boolean(v.json), pretty: !v.json })
}
function resolveAuthAccess(
  socketPath: string, runtime: string, explicitRuntime: boolean, verb: string, v: CliValues,
): Access {
  if (verb === 'notice.emit') return { socketPath }
  const envFile = process.env.ANCHOR_AUTH_FILE
  const generation = process.env.ANCHOR_GENERATION
  if (envFile) return { socketPath, secret: readSecretFile(envFile), ...(generation && { generation }) }
  if (!explicitRuntime || v.operator) {
    const opFile = join(runtime, 'operator.key')
    if (existsSync(opFile)) return { socketPath, secret: readSecretFile(opFile, 'INSECURE_OPERATOR_KEY', 'INVALID_OPERATOR_KEY') }
  }
  return { socketPath, ...(generation && { generation }) }
}
async function main() {
  const { positionals, values } = parseCliArgs(process.argv.slice(2))
  if (values.help) { console.log(helpText(positionals)); return }
  check(!(values.headless && values.interactive), 'PRESET_CONFLICT')
  if (!positionals.length && ((process.stdin.isTTY && process.stdout.isTTY) || values.track || values['dry-run'])) positionals.push('open')
  if (!positionals.length) { console.log(helpText()); return }

  const head = positionals[0]
  if (head === 'config') { await handleConfig(positionals.slice(1), values); return }
  if (head === 'doctor') { await handleDoctor(Boolean(values.json)); return }
  if (head === 'init') { await handleInit(positionals.slice(1), values); return }
  if (head === 'open') {
    const outcome = await openStation({
      ...((positionals[1] ?? values.workspace) && { workspace: positionals[1] ?? values.workspace }),
      ...(values.track && { trackId: values.track }),
      ...(values.new && { takeoverNew: true }),
      ...(values.preset && { preset: values.preset }),
      ...(values.host && { host: parseHost(values.host) }),
      ...(values.model && { model: values.model }),
      ...(values.thinking && { thinking: parseThinking(values.thinking) }),
      ...(values.effort && { effort: parseEffort(values.effort) }),
      ...(values.headless && { headless: true }), ...(values.interactive && { interactive: true }),
      ...(values.conversation && { conversationId: values.conversation }),
      ...(values['dry-run'] && { dryRun: true }),
    })
    console.log(values.json ? JSON.stringify(outcome) : outcome.message)
    return
  }

  const file = process.env.ANCHOR_AUTH_FILE
  const rawVerb = positionals.join('.')
  if (rawVerb === 'key') {
    check(file, 'AUTH_FILE_REQUIRED')
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    print({ state: 'read', result: { claim: digest(readSecretFile(file)) } }, { rawJson: true })
    return
  }

  const { runtime, socketPath, explicit } = resolveRuntimeSocket()
  if (rawVerb === 'daemon.status') { print(await status(socketPath), { rawJson: true }); return }
  if (rawVerb === 'daemon.start') { print(await start(runtime), { rawJson: true }); return }
  if (rawVerb === 'daemon.stop') {
    const st = await status(socketPath)
    check(st.state === 'read', 'WIRE_UNAVAILABLE')
    const info = parseStatus(st.result)
    process.kill(info.pid, 'SIGTERM')
    // A signal is only a request: the daemon can decline it after a fresh station check.
    for (let i = 0; i < 200; i++) {
      await delay(50)
      try { process.kill(info.pid, 0) }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
        console.log(JSON.stringify({ state: 'read', result: { stopped: info.pid, daemonId: info.daemonId } }))
        return
      }
    }
    throw fault('IN_FLIGHT', 'Stop not confirmed. Check daemon status, managed activity and AGY registration before retrying.')
  }

  const workspace = resolveWorkspaceAddress(values.workspace)
  // Flag, tool and JSON clients submit the same intent. No in-process launcher or self-confirmation.
  if (rawVerb === 'watch') {
    const access = resolveAuthAccess(socketPath, runtime, explicit, 'watch', values)
    await watch(access, workspace, r => print(r, { pretty: Boolean(values.pretty), verb: 'view', rawJson: Boolean(values.json) }))
    return
  }
  if (rawVerb === 'view' && values.tui) {
    const access = resolveAuthAccess(socketPath, runtime, explicit, 'view', values)
    const fetchView = async () => {
      const r = await call(access, { workspace, command: { verb: 'view' } })
      check(r.state === 'read', 'BAD_SNAPSHOT', r.state === 'rejected' || r.state === 'unknown' ? r.reason : 'Unexpected reply state')
      return r.result
    }
    const surface = createHerdrSurface(loadGlobalConfig().surface)
    await runStandaloneOverlay({ initialView: await fetchView(), onRefresh: fetchView,
      onSelectTrack: id => navigateStation(id, fetchView, surface) })
    return
  }

  // Flag-driven CLI first (never blocks on open stdin pipes); fallback to stdin-JSON for raw Wire verbs.
  const parsed = buildFlagCommand(positionals, values, { runtime, workspaceRoot: workspace })
  const stdinText = parsed || process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim()
  const hasStdinJson = stdinText.length > 0
  const verb = parsed ? parsed.verb : rawVerb
  const access = resolveAuthAccess(socketPath, runtime, explicit, verb, values)
  let command: Record<string, unknown>
  if (parsed) {
    command = { verb, ...parsed.fields }
  } else {
    const fields: unknown = hasStdinJson ? JSON.parse(stdinText) : {}
    check(fields && typeof fields === 'object' && !Array.isArray(fields) && !('verb' in fields), 'INVALID_FIELDS')
    command = verb === 'notice.emit' ? { verb, notice: fields } : { verb, ...fields }
  }
  const read = isRead(command)
  check(!read || !values.op, 'READ_ONLY')
  const input = { workspace, command, ...(!read && { opId: values.op ?? randomUUID() }) }
  const pretty = Boolean(values.pretty) || (Boolean(parsed) && !values.json && !hasStdinJson && Boolean(process.stdout.isTTY))
  if (values['dry-run']) {
    if (verb === 'assignment.resume' && typeof command.trackId === 'string') {
      const track = await inspectTrack(access, workspace, command.trackId)
      checkResume(track.assignment, command.launchMode, command.effort)
      check(track.generation === command.expectedGeneration, 'STALE_BINDING')
    }
    console.log(JSON.stringify({ dryRun: true, command }))
    return
  }
  print(await call(access, input), {
    pretty,
    verb,
    rawJson: Boolean(values.json) || hasStdinJson || !parsed,
    ...(parsed?.extraNote && { note: parsed.extraNote }),
  })
}
main().catch(error => {
  const err = error instanceof Fault ? error : S.isSchemaError(error) || error instanceof SyntaxError
    ? fault('INVALID_SCHEMA', 'Invalid JSON or command fields') : fault('CLIENT_ERROR', String(error))
  print({ state: 'rejected', code: err.code, reason: err.message }, { rawJson: true })
})
