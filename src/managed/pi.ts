// North@3581870 architecture#transport. Explicit, headless Pi SDK, never a terminal or a shell.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import * as S from 'effect/Schema'
import type { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Managed, Observation, Profile } from '../core/transport.js'
import { decode, Id, requireThat as check, Text } from '../wire/schema.js'
import { mateInstructions, message } from '../client/message.js'
import { tools } from '../client/tools.js'

const thinking = S.Literals(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const settings = S.Struct({ mate: S.optionalKey(Id), presets: S.NonEmptyArray(S.Struct({
  name: Id, host: S.Literal('pi'), model: Text, thinking: S.optionalKey(thinking),
})) })
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function privateDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  const stat = lstatSync(dir)
  check(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'UNSAFE_SESSION_DIRECTORY')
  return dir
}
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
export function configured(runtime: string) {
  const file = join(runtime, 'managed.json')
  if (!existsSync(file)) return undefined
  const st = lstatSync(file)
  check(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077), 'UNSAFE_MANAGED_CONFIG')
  const config = decode(settings)(JSON.parse(readFileSync(file, 'utf8')))
  const presets = new Map(config.presets.map(p => [p.name, p]))
  check(presets.size === config.presets.length && (!config.mate || presets.has(config.mate)), 'BAD_PRESET')
  const agentDir = privateDir(join(runtime, 'pi'))
  function resolve(request: Partial<Profile>): Profile {
    const preset = request.preset ?? config.mate
    const p = preset && presets.get(preset)
    check(p, 'PRESET_REQUIRED')
    check((!request.host || request.host === p.host) && (!request.model || request.model === p.model) &&
      (!request.thinking || request.thinking === p.thinking), 'PRESET_CONFLICT')
    return { host: p.host, model: p.model, preset: p.name, ...(p.thinking && { thinking: p.thinking }) }
  }
  return (cwd: string, socketPath: string): Managed => ({
    mode: 'managed', resolve,
    async prepare(intent, changed) {
      const { ModelRuntime, DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession } =
        await import('@earendil-works/pi-coding-agent')
      const { profile, trackId, generation } = intent
      const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'),
        modelsStorePath: join(agentDir, 'catalog'), allowModelNetwork: false })
      const slash = profile.model.indexOf('/')
      const model = slash > 0 && runtime.getModel(profile.model.slice(0, slash), profile.model.slice(slash + 1))
      check(model && runtime.hasConfiguredAuth(model.provider), 'MODEL_UNAVAILABLE', runtime.getError() ?? 'Model or credentials unavailable')
      const level = profile.thinking ? decode(thinking)(profile.thinking) : undefined
      const secret = randomBytes(32).toString('hex')
      const credential = { socketPath, secret, generation: String(generation) }
      const dir = privateDir(join(privateDir(join(cwd, '.anchor', 'sessions')), digest(trackId)))
      const manager = intent.kind === 'resume' ? reopen(SessionManager, dir, cwd, intent.resumeHandle) : SessionManager.create(cwd, dir)
      const path = manager.getSessionFile()
      check(path, 'NO_SESSION_REFERENCE')
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
      const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noThemes: true,
        noSkills: true, noPromptTemplates: true, noContextFiles: true, systemPromptOverride: () => mateInstructions,
        appendSystemPromptOverride: () => [] })
      await loader.reload()
      const customTools = tools('mate', () => ({ workspace: cwd, access: credential }))
      const { session, modelFallbackMessage } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model,
        ...(level && { thinkingLevel: level }), sessionManager: manager, settingsManager, resourceLoader: loader,
        noTools: 'builtin', customTools })
      let released = false
      let turn: string | undefined
      let running = false
      const observe = (): Observation => released ? { state: 'unknown', reason: 'Released' } :
        session.isIdle && !running ? { state: 'idle' } : { state: 'busy', ...(turn && session.isStreaming && { turn }) }
      try {
        const active = new Set(session.getActiveToolNames())
        check(!modelFallbackMessage && session.model?.provider === model.provider && session.model.id === model.id &&
          (!level || session.thinkingLevel === level) && customTools.every(t => active.has(t.name)) && active.size === customTools.length,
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
              if (state.state !== 'busy' || state.turn !== packet.turn) return { status: 'rejected', reason: 'Turn changed' }
              await session.sendCustomMessage(message(packet.batchId, packet.items), { deliverAs: 'steer', triggerTurn: true })
            } else {
              if (state.state !== 'idle') return { status: 'rejected', reason: 'Session not idle' }
              running = true
              // The SDK promise spans the entire run. Observe this exact native message instead; never wait for a model.
              const receipt = Promise.withResolvers<'accepted' | 'unknown'>()
              const timer = setTimeout(() => receipt.resolve('unknown'), 2500)
              const unsubscribe = session.subscribe(event => {
                if (event.type !== 'message_end' || event.message.role !== 'custom' || event.message.customType !== 'anchor.delivery') return
                const data = event.message.details
                if (data && typeof data === 'object' && 'batchId' in data && data.batchId === packet.batchId) receipt.resolve('accepted')
              })
              try {
                void session.sendCustomMessage(message(packet.batchId, packet.items), { deliverAs: 'followUp', triggerTurn: true })
                  .catch(e => { receipt.reject(e); changed({ failure: String(e) }) })
                  .finally(() => { running = false; changed() })
                if (await receipt.promise === 'unknown') return { status: 'unknown', reason: 'No matching Pi message event' }
              } finally { clearTimeout(timer); unsubscribe() }
            }
            return { status: 'accepted' }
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
