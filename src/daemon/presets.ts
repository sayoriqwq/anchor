import type { HostBinding, Id, PresetModelSnapshot } from '@/wire'
import { Context, Effect, FileSystem, Layer, Option, Path, Record, Schema } from 'effect'
import { Fault, Id as IdSchema, PresetModelSnapshot as PresetModelSnapshotSchema, STRICT_PARSE_OPTIONS } from '@/wire'

const PresetConfigMapSchema = Schema.Record(IdSchema, PresetModelSnapshotSchema)
const PresetConfigFileSchema = Schema.Struct({
  presets: PresetConfigMapSchema,
})
const PresetConfigFileJson = Schema.fromJsonString(PresetConfigFileSchema)
const decodePresetConfigFile = Schema.decodeUnknownEffect(PresetConfigFileJson, STRICT_PARSE_OPTIONS)

export type PresetMap = Readonly<Record<string, PresetModelSnapshot>>

export interface PresetResolver {
  readonly resolveForBinding: (
    binding: HostBinding,
    preset?: Id | undefined,
  ) => Effect.Effect<PresetModelSnapshot, Fault>
  readonly getPreset: (preset: Id) => Effect.Effect<Option.Option<PresetModelSnapshot>, Fault>
}

export class PresetResolverService extends Context.Service<PresetResolverService, PresetResolver>()(
  'anchor/daemon/presets/PresetResolverService',
) {}

function makePresetResolverFromMap(presets: PresetMap): PresetResolver {
  return PresetResolverService.of({
    getPreset: preset => Effect.succeed(Record.get(presets, preset)),
    resolveForBinding: (binding, preset) => {
      if (preset !== undefined) {
        const matched = Record.get(presets, preset)
        if (Option.isSome(matched)) {
          return Effect.succeed({
            ...matched.value,
            preset,
            host: binding._tag,
          })
        }
        return Effect.succeed({
          preset,
          host: binding._tag,
        })
      }
      return Effect.succeed({
        host: binding._tag,
      })
    },
  })
}

export function layerPresetResolver(options: {
  readonly configDir?: string | undefined
  readonly presets?: PresetMap | undefined
}) {
  if (options.presets !== undefined)
    return Layer.succeed(PresetResolverService, makePresetResolverFromMap(options.presets))

  return Layer.effect(
    PresetResolverService,
    Effect.gen(function* () {
      if (options.configDir === undefined)
        return makePresetResolverFromMap({})
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filePath = path.join(options.configDir, 'presets.json')
      const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
      if (!exists)
        return makePresetResolverFromMap({})
      const raw = yield* fs.readFileString(filePath).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to read ${filePath}: ${err.message}` })),
      )
      const parsed = yield* decodePresetConfigFile(raw).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: `Invalid ${filePath}: ${err.message}` })),
      )
      return makePresetResolverFromMap(parsed.presets)
    }),
  )
}
