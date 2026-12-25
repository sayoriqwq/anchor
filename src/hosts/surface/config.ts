import type { Id, NudgePreference, PresetModelSnapshot, WorkspaceId } from '@/wire'
import { pid } from 'node:process'
import { Clock, Effect, FileSystem, Option, Path, Random, Record, Schema, String as Str } from 'effect'
import {
  Fault,
  Id as IdSchema,
  PresetModelSnapshot as PresetModelSnapshotSchema,
  STRICT_PARSE_OPTIONS,
  Text,
  WorkspaceConfig,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'

const opt = Schema.optional

const SurfaceWorkspaceEntry = Schema.Struct({
  rootPath: Text,
  herdrSession: opt(Text),
})
export type SurfaceWorkspaceEntry = typeof SurfaceWorkspaceEntry.Type

const SurfaceHerdrConfig = Schema.Struct({
  enabled: Schema.Boolean,
  session: opt(Text),
})

const SurfaceLoopbackPort = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(65535),
)

const SurfaceLoopbackConfig = Schema.Struct({
  enabled: Schema.Boolean,
  port: opt(SurfaceLoopbackPort),
})

const SurfaceRolesConfig = Schema.Struct({
  firstmate: opt(IdSchema),
  mate: opt(IdSchema),
})

export const SurfaceConfig = Schema.Struct({
  herdr: opt(SurfaceHerdrConfig),
  loopback: opt(SurfaceLoopbackConfig),
  roles: opt(SurfaceRolesConfig),
  workspaces: Schema.Record(WorkspaceIdSchema, SurfaceWorkspaceEntry),
})
export type SurfaceConfig = typeof SurfaceConfig.Type

const SurfaceConfigJson = Schema.fromJsonString(SurfaceConfig)
const PrettySurfaceConfigJson = Schema.fromJsonString(SurfaceConfig, { space: 2 })
const decodeSurfaceConfig = Schema.decodeUnknownEffect(SurfaceConfigJson, STRICT_PARSE_OPTIONS)
const encodePrettySurfaceConfig = Schema.encodeEffect(PrettySurfaceConfigJson)

const WorkspaceConfigJson = Schema.fromJsonString(WorkspaceConfig)
const decodeWorkspaceConfig = Schema.decodeUnknownEffect(WorkspaceConfigJson, STRICT_PARSE_OPTIONS)
const encodeWorkspaceConfig = Schema.encodeEffect(WorkspaceConfigJson)
const decodeText = Schema.decodeEffect(Text)

const PresetConfigFileJson = Schema.fromJsonString(
  Schema.Struct({
    presets: Schema.Record(IdSchema, PresetModelSnapshotSchema),
  }),
)
const decodePresetConfigFile = Schema.decodeUnknownEffect(PresetConfigFileJson, STRICT_PARSE_OPTIONS)

export const SURFACE_CONFIG_FILENAME = 'surface.json' as const

export const EMPTY_SURFACE_CONFIG: SurfaceConfig = {
  workspaces: {},
}

export const loadSurfaceConfig = Effect.fn('hosts/surface/config/loadSurfaceConfig')(function* (configDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filePath = path.join(configDir, SURFACE_CONFIG_FILENAME)
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
  if (!exists)
    return EMPTY_SURFACE_CONFIG
  const raw = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to read ${filePath}: ${err.message}` })),
  )
  return yield* decodeSurfaceConfig(raw).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Invalid ${filePath}: ${err.message}` })),
  )
})

export const saveSurfaceConfig = Effect.fn('hosts/surface/config/saveSurfaceConfig')(function* (
  configDir: string,
  config: SurfaceConfig,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const target = path.join(configDir, SURFACE_CONFIG_FILENAME)
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  const tmpPath = path.join(configDir, `.surface.${now}.${pid}.${nonce.toString(36)}.tmp`)
  const encoded = yield* encodePrettySurfaceConfig(config).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const pretty = `${encoded}\n`

  let renamed = false
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(tmpPath, pretty).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
    yield* fs.chmod(tmpPath, 0o600).pipe(Effect.orElseSucceed(() => undefined))
    yield* fs.rename(tmpPath, target).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
    renamed = true
  }).pipe(
    Effect.onExit(() =>
      renamed
        ? Effect.void
        : fs.remove(tmpPath).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  )
  return target
})

export const loadConfiguredPresets = Effect.fn('hosts/surface/config/loadConfiguredPresets')(function* (
  configDir: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filePath = path.join(configDir, 'presets.json')
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
  if (!exists)
    return {} as Readonly<Record<string, PresetModelSnapshot>>
  const raw = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to read ${filePath}: ${err.message}` })),
  )
  const parsed = yield* decodePresetConfigFile(raw).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Invalid ${filePath}: ${err.message}` })),
  )
  return parsed.presets as Readonly<Record<string, PresetModelSnapshot>>
})

export function filterPiPresets(
  presets: Readonly<Record<string, PresetModelSnapshot>>,
): Readonly<Record<string, PresetModelSnapshot>> {
  return Record.filter(presets, snap => snap.host === 'Pi')
}

export interface DiscoveredWorkspace {
  readonly workspaceId: WorkspaceId
  readonly rootPath: string
  readonly config: WorkspaceConfig
}

export const discoverWorkspaceConfig = Effect.fn('hosts/surface/config/discoverWorkspaceConfig')(function* (
  startDir: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(startDir)

  while (true) {
    const configPath = path.join(current, '.anchor', 'config.json')
    const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))
    if (exists) {
      const raw = yield* fs.readFileString(configPath).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Failed to read ${configPath}: ${err.message}` })),
      )
      const parsed = yield* decodeWorkspaceConfig(raw).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Invalid ${configPath}: ${err.message}` })),
      )
      const rootPath = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current))
      return Option.some<DiscoveredWorkspace>({
        workspaceId: parsed.workspaceId,
        rootPath,
        config: parsed,
      })
    }
    const parent = path.dirname(current)
    if (parent === current)
      return Option.none<DiscoveredWorkspace>()
    current = parent
  }
})

export function resolveEffectiveHerdrSession(
  surface: SurfaceConfig,
  workspaceId?: WorkspaceId | undefined,
): { readonly enabled: boolean, readonly session: string | undefined } {
  const wsEntry = workspaceId !== undefined
    ? Option.getOrUndefined(Record.get(surface.workspaces, workspaceId))
    : undefined
  const enabled = surface.herdr?.enabled === true
  const session = wsEntry?.herdrSession ?? surface.herdr?.session
  return { enabled, session }
}

export function buildPiArgsForPreset(preset: PresetModelSnapshot | undefined): Array<string> {
  if (preset === undefined)
    return []
  const args: Array<string> = []
  const fullModel = preset.provider !== undefined && preset.model !== undefined
    ? `${preset.provider}/${preset.model}`
    : preset.model
  if (fullModel !== undefined)
    args.push('--model', fullModel)
  if (preset.thinkingLevel !== undefined)
    args.push('--thinking', preset.thinkingLevel)
  if (preset.args !== undefined) {
    for (const extra of preset.args)
      args.push(extra)
  }
  return args
}

export function resolvePresetOption(
  presets: Readonly<Record<string, PresetModelSnapshot>>,
  presetId: Id | undefined,
): Option.Option<PresetModelSnapshot> {
  return presetId !== undefined
    ? Record.get(presets, presetId)
    : Option.none()
}

export function suggestWorkspaceIdFromDir(dirPath: string): string {
  const normalized = Str.replace(/\/+$/gu, '')(dirPath)
  const parts = Str.split('/')(normalized)
  const base = parts[parts.length - 1] ?? ''
  const stripped = Str.replace(/[-_]?workspace$/iu, '')(base)
  const raw = stripped.length > 0
    ? stripped
    : base
  const cleaned = Str.replace(/[^\w.:-]+/gu, '-')(raw)
  const trimmed = Str.replace(/^-+|-+$/gu, '')(cleaned)
  return trimmed.length > 0
    ? Str.slice(0, 64)(trimmed)
    : 'workspace'
}

export interface InitializeWorkspaceOptions {
  readonly workspaceId: WorkspaceId
  readonly targetDir: string
  readonly configDir: string
  readonly nudgePreference: NudgePreference
  readonly herdrSession?: string | undefined
  readonly noHerdr?: boolean | undefined
  readonly force?: boolean | undefined
}

export const initializeWorkspace = Effect.fn('hosts/surface/config/initializeWorkspace')(function* (
  options: InitializeWorkspaceOptions,
) {
  if (options.noHerdr === true && options.herdrSession !== undefined) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: 'Cannot pass both --no-herdr and --herdr-session.',
    })
  }

  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const targetRoot = path.resolve(options.targetDir)
  const anchorDir = path.join(targetRoot, '.anchor')
  const configPath = path.join(anchorDir, 'config.json')
  const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))
  if (exists && options.force !== true) {
    return yield* Fault.make({
      code: 'CONFLICT',
      message: `${configPath} already exists (pass --force to overwrite).`,
    })
  }

  const currentSurface = yield* loadSurfaceConfig(options.configDir)
  const encoded = yield* encodeWorkspaceConfig({
    workspaceId: options.workspaceId,
    nudgePreference: options.nudgePreference,
  }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  yield* fs.makeDirectory(anchorDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* fs.writeFileString(configPath, `${encoded}\n`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* fs.chmod(configPath, 0o600).pipe(Effect.orElseSucceed(() => undefined))

  const realRoot = yield* fs.realPath(targetRoot).pipe(Effect.orElseSucceed(() => targetRoot))
  const rootText = yield* decodeText(realRoot).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
  )
  const effectiveSessionRaw = options.noHerdr === true
    ? undefined
    : (options.herdrSession ?? (currentSurface.herdr?.enabled === true
        ? options.workspaceId
        : undefined))
  const effectiveSession = effectiveSessionRaw !== undefined
    ? yield* decodeText(effectiveSessionRaw).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    : undefined

  const nextWorkspaces = Record.set(currentSurface.workspaces, options.workspaceId, {
    rootPath: rootText,
    ...(effectiveSession !== undefined
      ? { herdrSession: effectiveSession }
      : {}),
  })
  const nextHerdr = options.noHerdr === true
    ? {
        enabled: false,
        ...(currentSurface.herdr?.session !== undefined
          ? { session: currentSurface.herdr.session }
          : {}),
      }
    : currentSurface.herdr
  yield* saveSurfaceConfig(options.configDir, {
    ...(nextHerdr !== undefined
      ? { herdr: nextHerdr }
      : {}),
    ...(currentSurface.loopback !== undefined
      ? { loopback: currentSurface.loopback }
      : {}),
    ...(currentSurface.roles !== undefined
      ? { roles: currentSurface.roles }
      : {}),
    workspaces: nextWorkspaces,
  })
  return {
    workspaceId: options.workspaceId,
    rootPath: realRoot,
    configPath,
    herdrSession: effectiveSession,
  }
})
