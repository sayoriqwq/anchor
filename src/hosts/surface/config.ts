import type { Id, PresetModelSnapshot, WorkspaceId } from '@/wire'
import { pid } from 'node:process'
import { Clock, Effect, FileSystem, Option, Path, Random, Record, Schema } from 'effect'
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

const SurfaceRolesConfig = Schema.Struct({
  firstmate: opt(IdSchema),
  mate: opt(IdSchema),
})

export const SurfaceConfig = Schema.Struct({
  herdr: opt(SurfaceHerdrConfig),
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
