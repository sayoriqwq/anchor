// North@3581870 projects/anchor/{consumer,lifecycle,surface}.md — ~/.config/anchor/ global config & runtime resolution.
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import * as S from 'effect/Schema'
import { decode, Id, requireThat as check, Text } from '../wire/schema.js'
import { assertPrivateDir, assertPrivateFile, socketPathFor } from '../client/wire.js'

const opt = S.optionalKey
export const ThinkingLevel = S.Literals(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export type ThinkingLevel = typeof ThinkingLevel.Type
export const ToolProfile = S.Literals(['anchor-only', 'readonly', 'coding'])
export type ToolProfile = typeof ToolProfile.Type
export const PresetConfig = S.Struct({
  host: S.Literal('pi'),
  model: Text,
  thinking: opt(ThinkingLevel),
  tools: opt(ToolProfile),
  piAgentDir: opt(Text),
})
export type PresetConfig = typeof PresetConfig.Type
export const SurfaceConfig = S.Struct({
  terminal: S.Literals(['none', 'herdr']),
  herdrSession: opt(Id),
})
export type SurfaceConfig = typeof SurfaceConfig.Type
export const GlobalConfig = S.Struct({
  presets: S.Record(Id, PresetConfig),
  roles: S.Struct({ firstmate: opt(Id), mate: opt(Id) }),
  allowModelNetwork: opt(S.Boolean),
  surface: SurfaceConfig,
  workspaces: S.Record(Id, Text),
})
export type GlobalConfig = typeof GlobalConfig.Type

const parseGlobalConfig = decode(GlobalConfig)
const parseId = decode(Id)

export function emptyGlobalConfig(): GlobalConfig {
  return { presets: {}, roles: {}, surface: { terminal: 'none' }, workspaces: {} }
}
export function configDir(): string {
  const override = process.env.ANCHOR_CONFIG_DIR
  if (override) {
    check(isAbsolute(override), 'PRIVATE_RUNTIME_REQUIRED', 'ANCHOR_CONFIG_DIR must be absolute')
    return override
  }
  return join(homedir(), '.config', 'anchor')
}
export function configFile(): string {
  return join(configDir(), 'config.json')
}
export function loadGlobalConfig(): GlobalConfig {
  const file = configFile()
  if (!existsSync(file)) return emptyGlobalConfig()
  assertPrivateFile(file, 'UNSAFE_MANAGED_CONFIG')
  return parseGlobalConfig(JSON.parse(readFileSync(file, 'utf8')))
}
export function saveGlobalConfig(config: GlobalConfig): string {
  const valid = parseGlobalConfig(config)
  const dir = assertPrivateDir(configDir(), 'UNSAFE_DIRECTORY', true)
  const file = join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600, flush: true })
  return file
}
export function defaultRuntimeDir(): string {
  const explicit = process.env.ANCHOR_RUNTIME
  if (explicit !== undefined && explicit.length > 0) {
    check(isAbsolute(explicit), 'PRIVATE_RUNTIME_REQUIRED')
    return explicit
  }
  const fallback = join(homedir(), '.local', 'state', 'anchor')
  check(Buffer.byteLength(join(fallback, 'control.sock')) < 103, 'SOCKET_PATH_TOO_LONG')
  return fallback
}
export function isExplicitRuntime(): boolean {
  return Boolean(process.env.ANCHOR_RUNTIME)
}
export function resolveRuntimeSocket(): { runtime: string; socketPath: string; explicit: boolean } {
  const runtime = defaultRuntimeDir()
  return { runtime, socketPath: socketPathFor(runtime), explicit: isExplicitRuntime() }
}
export function findInitializedWorkspace(startDir = process.cwd()): string | undefined {
  let cur = resolve(startDir)
  if (!existsSync(cur)) return undefined
  cur = realpathSync(cur)
  if (!lstatSync(cur).isDirectory()) cur = dirname(cur)
  while (true) {
    if (existsSync(join(cur, '.anchor', 'config.json'))) return cur
    const parent = dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}
export function resolveWorkspaceAddress(explicit?: string): string {
  const raw = explicit ?? process.env.ANCHOR_WORKSPACE
  if (raw) {
    if (raw.startsWith('@')) {
      const cfg = loadGlobalConfig()
      const alias = raw.slice(1)
      return cfg.workspaces[alias] ?? raw
    }
    return resolve(raw)
  }
  const discovered = findInitializedWorkspace()
  check(discovered, 'WORKSPACE_REQUIRED', 'No .anchor workspace found from current directory; run `anchor init` or pass -w ROOT')
  return discovered
}
export function registerWorkspaceInConfig(name: string, root: string): void {
  const id = parseId(name)
  const cfg = loadGlobalConfig()
  const next: GlobalConfig = { ...cfg, workspaces: { ...cfg.workspaces, [id]: realpathSync(root) } }
  saveGlobalConfig(next)
}
export function resolveRolePreset(
  cfg: GlobalConfig,
  role: 'firstmate' | 'mate',
  override?: { preset?: string; model?: string; thinking?: ThinkingLevel },
): { preset?: string; model?: string; thinking?: ThinkingLevel; tools?: ToolProfile; piAgentDir?: string } {
  const presetName = override?.preset ?? cfg.roles[role]
  const p = presetName ? cfg.presets[presetName] : undefined
  if (override?.preset) check(p, 'PRESET_REQUIRED', `Unknown preset: ${override.preset}`)
  const model = override?.model ?? p?.model
  const thinking = override?.thinking ?? p?.thinking
  return {
    ...(presetName !== undefined && { preset: presetName }),
    ...(model !== undefined && { model }),
    ...(thinking !== undefined && { thinking }),
    ...(p?.tools !== undefined && { tools: p.tools }),
    ...(p?.piAgentDir !== undefined && { piAgentDir: p.piAgentDir }),
  }
}
