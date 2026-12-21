// North@3581870 architecture#transport. Explicit, headless Pi SDK, never a terminal or a shell.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import * as S from 'effect/Schema'
import type { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Managed, Observation, Profile } from '../core/transport.js'
import { decode, Id, requireThat as check, Text } from '../wire/schema.js'
import { awaitAdmission, deliveryBatchId, mateInstructions, message } from '../client/message.js'
import { tools } from '../client/tools.js'
import { assertPrivateDir, assertPrivateFile, digest } from '../client/wire.js'

const thinking = S.Literals(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const effort = S.Literals(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const launchMode = S.Literals(['interactive', 'headless'])
const toolProfile = S.Literals(['anchor-only', 'readonly', 'coding'])
const presetEntry = S.Struct({
  name: Id, host: S.Literal('pi'), model: Text,
  thinking: S.optionalKey(thinking),
  tools: S.optionalKey(toolProfile),
  piAgentDir: S.optionalKey(Text),
})
const settings = S.Struct({
  mate: S.optionalKey(Id),
  allowModelNetwork: S.optionalKey(S.Boolean),
  presets: S.NonEmptyArray(presetEntry),
})
const globalBridge = S.Struct({
  presets: S.Record(Id, S.Struct({
    host: S.Literals(['pi', 'agy']), model: Text,
    mode: S.optionalKey(launchMode),
    thinking: S.optionalKey(thinking),
    effort: S.optionalKey(effort),
    tools: S.optionalKey(toolProfile),
    piAgentDir: S.optionalKey(Text),
  })),
  roles: S.Struct({ firstmate: S.optionalKey(Id), mate: S.optionalKey(Id) }),
  allowModelNetwork: S.optionalKey(S.Boolean),
  surface: S.Struct({ terminal: S.Literals(['none', 'herdr']), herdrSession: S.optionalKey(Id) }),
  workspaces: S.Record(Id, Text),
})
const parseSettings = decode(settings)
const parseGlobalBridge = decode(globalBridge)
const parseThinking = decode(thinking)
function reopen(manager: typeof SessionManager, dir: string, cwd: string, handle: string) {
  check(basename(handle) === handle && handle.endsWith('.jsonl'), 'BAD_RESUME_HANDLE')
  const file = join(dir, handle)
  const st = lstatSync(file)
  check(st.isFile() && st.nlink === 1 && st.size > 0 && st.uid === process.getuid?.(), 'INVALID_SESSION')
  // Pi's open() initializes missing/empty files. Reject before calling it and check the saved identity afterwards.
  const header = JSON.parse(readFileSync(file, 'utf8').split('\n', 1)[0] ?? '')
  check(header.type === 'session' && header.version === 3 && header.cwd === cwd && typeof header.id === 'string' &&
    handle.endsWith(`_${header.id}.jsonl`), 'SESSION_MISMATCH')
  const restored = manager.open(file, dir, cwd)
  check(restored.getSessionId() === header.id && restored.getSessionFile() === file, 'SESSION_MISMATCH')
  return restored
}
function loadManagedConfig(runtime: string): typeof settings.Type | undefined {
  const localFile = join(runtime, 'managed.json')
  if (existsSync(localFile)) {
    assertPrivateFile(localFile, 'UNSAFE_MANAGED_CONFIG')
    return parseSettings(JSON.parse(readFileSync(localFile, 'utf8')))
  }
  // Only read global ~/.config/anchor/config.json when ANCHOR_CONFIG_DIR is set or runtime is the default user runtime.
  const cfgDir = process.env.ANCHOR_CONFIG_DIR
    ?? (runtime === join(homedir(), '.local', 'state', 'anchor') ? join(homedir(), '.config', 'anchor') : undefined)
  if (!cfgDir) return undefined
  const globalFile = join(cfgDir, 'config.json')
  if (!existsSync(globalFile)) return undefined
  assertPrivateFile(globalFile, 'UNSAFE_MANAGED_CONFIG')
  const g = parseGlobalBridge(JSON.parse(readFileSync(globalFile, 'utf8')))
  const list = Object.entries(g.presets)
    .filter(([, p]) => p.host === 'pi' && p.mode !== 'interactive')
    .map(([name, p]) => ({
      name,
      host: 'pi' as const,
      model: p.model,
      ...(p.thinking !== undefined && { thinking: p.thinking }),
      ...(p.tools !== undefined && { tools: p.tools }),
      ...(p.piAgentDir !== undefined && { piAgentDir: p.piAgentDir }),
    }))
  if (!list.length) return undefined
  const [head, ...tail] = list
  const piNames = new Set(list.map(p => p.name))
  return {
    ...(g.roles.mate && piNames.has(g.roles.mate) && { mate: g.roles.mate }),
    ...(g.allowModelNetwork !== undefined && { allowModelNetwork: g.allowModelNetwork }),
    presets: [head!, ...tail],
  }
}
export function configured(runtime: string) {
  const config = loadManagedConfig(runtime)
  if (!config) return undefined
  const presets = new Map(config.presets.map(p => [p.name, p]))
  check(presets.size === config.presets.length && (!config.mate || presets.has(config.mate)), 'BAD_PRESET')
  const defaultMate = config.mate
  const defaultAgentDir = assertPrivateDir(join(runtime, 'pi'), 'UNSAFE_SESSION_DIRECTORY', true)
  const allowModelNetwork = config.allowModelNetwork === true && process.env.ANCHOR_LIVE === '1' && process.env.PI_OFFLINE !== '1'
  function resolve(request: Partial<Profile>): Profile {
    const preset = request.preset ?? defaultMate
    const p = preset && presets.get(preset)
    check(p, 'PRESET_REQUIRED')
    check((!request.host || request.host === p.host) && (!request.model || request.model === p.model), 'PRESET_CONFLICT')
    const level = request.thinking ? parseThinking(request.thinking) : p.thinking
    check(!request.effort && request.launchMode !== 'interactive', 'PRESET_CONFLICT')
    return { host: p.host, model: p.model, preset: p.name, ...(level && { thinking: level }),
      ...(request.launchMode && { launchMode: request.launchMode }) }
  }
  return (cwd: string, socketPath: string): Managed => ({
    mode: 'managed', resolve,
    async prepare(intent, changed) {
      check(!intent.conversation, 'PRESET_CONFLICT')
      const {
        ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession,
      } = await import('@earendil-works/pi-coding-agent')
      const { profile, trackId, generation } = intent
      const presetConfig = profile.preset ? presets.get(profile.preset) : undefined
      const selectedTools = presetConfig?.tools ?? 'anchor-only'
      const customAgentDir = presetConfig?.piAgentDir
      const userPiDir = join(homedir(), '.pi', 'agent')
      const agentDir = customAgentDir && isAbsolute(customAgentDir)
        ? customAgentDir
        : allowModelNetwork && !existsSync(join(defaultAgentDir, 'auth.json')) && existsSync(join(userPiDir, 'auth.json'))
          ? userPiDir
          : defaultAgentDir
      const modelsFile = join(agentDir, 'models.json')
      const runtime = await ModelRuntime.create({
        authPath: join(agentDir, 'auth.json'),
        modelsPath: existsSync(modelsFile) ? modelsFile : null,
        modelsStorePath: join(agentDir, 'catalog'),
        allowModelNetwork,
      })
      const slash = profile.model.indexOf('/')
      const model = slash > 0 && runtime.getModel(profile.model.slice(0, slash), profile.model.slice(slash + 1))
      check(model && runtime.hasConfiguredAuth(model.provider), 'MODEL_UNAVAILABLE', runtime.getError() ?? 'Model or credentials unavailable')
      const level = profile.thinking ? parseThinking(profile.thinking) : undefined
      const secret = randomBytes(32).toString('hex')
      const credential = { socketPath, secret, generation: String(generation) }
      const sessionsDir = assertPrivateDir(join(cwd, '.anchor', 'sessions'), 'UNSAFE_SESSION_DIRECTORY', true)
      const dir = assertPrivateDir(join(sessionsDir, digest(trackId)), 'UNSAFE_SESSION_DIRECTORY', true)
      const manager = intent.kind === 'resume' ? reopen(SessionManager, dir, cwd, intent.resumeHandle) : SessionManager.create(cwd, dir)
      const path = manager.getSessionFile()
      check(path, 'NO_SESSION_REFERENCE')
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
      const loader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager, noExtensions: true, noThemes: true,
        noSkills: true, noPromptTemplates: true, noContextFiles: true,
        ...(selectedTools === 'anchor-only'
          ? { systemPromptOverride: () => mateInstructions, appendSystemPromptOverride: () => [] }
          : { appendSystemPromptOverride: () => [mateInstructions] }),
      })
      await loader.reload()
      const customTools = tools('mate', () => ({ workspace: cwd, access: credential }))
      const builtinNames = selectedTools === 'coding'
        ? ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
        : selectedTools === 'readonly' ? ['read', 'grep', 'find', 'ls'] : []
      const expectedNames = [...builtinNames, ...customTools.map(t => t.name)]
      const { session, modelFallbackMessage } = await createAgentSession({
        cwd, agentDir, modelRuntime: runtime, model,
        ...(level && { thinkingLevel: level }), sessionManager: manager, settingsManager, resourceLoader: loader,
        ...(builtinNames.length ? { tools: expectedNames } : { noTools: 'builtin' }), customTools,
      })
      let released = false
      let turn: string | undefined
      let running = false
      const observe = (): Observation => released ? { state: 'unknown', reason: 'Released' } :
        session.isIdle && !running ? { state: 'idle' } : { state: 'busy', ...(turn && session.isStreaming && { turn }) }
      try {
        const active = new Set(session.getActiveToolNames())
        check(!modelFallbackMessage && session.model?.provider === model.provider && session.model.id === model.id &&
          (!level || session.thinkingLevel === level) && expectedNames.every(n => active.has(n)) && active.size === expectedNames.length,
        'HOST_MISMATCH', modelFallbackMessage ?? 'Model, reasoning level or tool list changed')
        const off = session.subscribe(event => {
          if (event.type === 'turn_start') { turn = randomUUID(); changed() }
          if (event.type === 'turn_end' || event.type === 'agent_settled') { turn = undefined; changed() }
          if (event.type === 'compaction_end' && event.result && !event.aborted) changed({ pressure: true })
          if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'error')
            changed({ failure: event.message.errorMessage ?? 'Model error' })
        })
        return { evidence: { ...intent, claim: digest(secret), resumeHandle: basename(path) }, observe,
          async deliver(packet) {
            const state = observe()
            if (packet.mode === 'steer') {
              // Check session.isStreaming synchronously right before sendCustomMessage so Pi never enters _startRun().
              if (state.state !== 'busy' || state.turn !== packet.turn || !session.isStreaming)
                return { status: 'rejected', reason: 'Turn changed' }
              await session.sendCustomMessage(message(packet.batchId, packet.items), { deliverAs: 'steer' })
              return { status: 'accepted' }
            }
            if (state.state !== 'idle') return { status: 'rejected', reason: 'Session not idle' }
            running = true
            // The SDK promise spans the entire run. Observe this exact native message instead; never wait for a model.
            const status = await awaitAdmission(
              onBatch => session.subscribe(event => {
                if (event.type !== 'message_end') return
                const id = deliveryBatchId(event.message)
                if (id) onBatch(id)
              }),
              fail => {
                void session.sendCustomMessage(message(packet.batchId, packet.items), { deliverAs: 'followUp', triggerTurn: true })
                  .catch(e => { fail(e); changed({ failure: String(e) }) })
                  .finally(() => { running = false; changed() })
              },
              packet.batchId,
              2500,
            )
            return status === 'accepted' ? { status: 'accepted' } : { status: 'unknown', reason: 'No matching Pi message event' }
          },
          async release() {
            if (released) return
            check(observe().state === 'idle', 'MANAGED_BUSY')
            off()
            session.dispose()
            released = true
          },
        }
      } catch (error) { session.dispose(); throw error }
    },
  })
}
