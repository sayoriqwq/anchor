import { env } from 'node:process'
import { NodeFileSystem, NodePath } from '@effect/platform-node'
import { beforeAll } from '@effect/vitest'
import { Context, Effect, FileSystem, Layer, Path, Record, String } from 'effect'

// Strip inherited live-session environment variables before loading test modules
// so isolated tests never touch the active desktop, Herdr window, or real ~/.config/anchor.
function stripsInheritedEnv(key: string): boolean {
  return String.startsWith('ANCHOR_')(key) || String.startsWith('HERDR_')(key)
    || String.startsWith('PI_')(key) || String.startsWith('SY_')(key)
    || String.startsWith('SAYORI_')(key)
}

for (const key of Record.keys<string, string | undefined>(env)) {
  if (stripsInheritedEnv(key))
    Reflect.deleteProperty(env, key)
}

beforeAll(() => Effect.gen(function* () {
  const platform = yield* Layer.build(Layer.merge(NodeFileSystem.layer, NodePath.layer))
  const fs = Context.get(platform, FileSystem.FileSystem)
  const path = Context.get(platform, Path.Path)
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-test-home-' })
  env.HOME = home
  env.XDG_CONFIG_HOME = path.join(home, 'config')
  env.XDG_CACHE_HOME = path.join(home, 'cache')
  env.XDG_DATA_HOME = path.join(home, 'data')
  env.XDG_STATE_HOME = path.join(home, 'state')
  env.PI_CODING_AGENT_DIR = path.join(home, 'pi')
}))
