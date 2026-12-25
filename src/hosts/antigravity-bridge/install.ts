import { homedir } from 'node:os'
import { execPath } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { Fault } from '@/wire'

const PLUGIN_DIR_NAME = 'anchor-antigravity-bridge' as const

const PluginManifestSchema = Schema.Struct({
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  version: Schema.String,
})

const SidecarManifestSchema = Schema.Struct({
  display_name: Schema.String,
  description: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  restart_policy: Schema.Literal('always'),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

const encodePluginManifest = Schema.encodeEffect(Schema.fromJsonString(PluginManifestSchema, { space: 2 }))
const encodeSidecarManifest = Schema.encodeEffect(Schema.fromJsonString(SidecarManifestSchema, { space: 2 }))

function resolveBridgeEntryScript(): string {
  return fileURLToPath(new URL('./antigravity-bridge.js', import.meta.url))
}

export const installAntigravityBridgePlugin = Effect.fn('hosts/antigravity-bridge/install')(function* (options?: {
  readonly pluginsDir?: string | undefined
  readonly bridgeScriptPath?: string | undefined
  readonly nodeBin?: string | undefined
  readonly anchorRuntime?: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bridgeScript = options?.bridgeScriptPath ?? resolveBridgeEntryScript()
  const exists = yield* fs.exists(bridgeScript).pipe(Effect.orElseSucceed(() => false))
  if (!exists) {
    return yield* Fault.make({
      code: 'UNAVAILABLE',
      message: `Antigravity bridge bundle not found at ${bridgeScript}; run pnpm build first.`,
    })
  }
  const pluginsDir = options?.pluginsDir ?? path.join(homedir(), '.gemini', 'config', 'plugins')
  const pluginDir = path.join(pluginsDir, PLUGIN_DIR_NAME)
  const sidecarDir = path.join(pluginDir, 'sidecars', 'bridge')
  yield* fs.makeDirectory(sidecarDir, { recursive: true, mode: 0o700 }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  const pluginJson = yield* encodePluginManifest({
    name: PLUGIN_DIR_NAME,
    displayName: 'Anchor Antigravity Bridge',
    description: 'Bridges Anchor Daemon Seam 2 session provisioning and non-user wake delivery into Antigravity App.',
    version: '0.2.0',
  }).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))

  const sidecarJson = yield* encodeSidecarManifest({
    display_name: 'Anchor Bridge',
    description: 'Persistent Seam 2 UDS bridge connecting Antigravity App to Anchor Daemon.',
    command: options?.nodeBin ?? execPath,
    args: [bridgeScript],
    restart_policy: 'always',
    ...(options?.anchorRuntime !== undefined
      ? {
          env: { ANCHOR_RUNTIME: options.anchorRuntime },
        }
      : {}),
  }).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))

  yield* fs.writeFileString(path.join(pluginDir, 'plugin.json'), `${pluginJson}\n`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  yield* fs.writeFileString(path.join(sidecarDir, 'sidecar.json'), `${sidecarJson}\n`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )

  return { pluginDir, bridgeScript } as const
})

export const uninstallAntigravityBridgePlugin = Effect.fn('hosts/antigravity-bridge/uninstall')(function* (options?: {
  readonly pluginsDir?: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pluginsDir = options?.pluginsDir ?? path.join(homedir(), '.gemini', 'config', 'plugins')
  const pluginDir = path.join(pluginsDir, PLUGIN_DIR_NAME)
  yield* fs.remove(pluginDir, { recursive: true, force: true }).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  return { pluginDir } as const
})
