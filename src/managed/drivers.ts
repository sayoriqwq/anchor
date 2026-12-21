// The daemon composition root is the only selector. Re-read private settings per new launch, not per workspace.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Managed, Profile } from '../core/transport.js'
import { requireThat as check } from '../wire/schema.js'
import { emptyGlobalConfig, loadGlobalConfig, mapThinkingToAgyEffort, type GlobalConfig } from '../surface/config.js'
import { createHerdrSurface, type HerdrSurface } from '../surface/herdr.js'
import { prepareTerminal, reconcileTerminal } from './interactive.js'
import { configured as sdk } from './pi.js'

export function configured(runtime: string, terminal?: (cfg: GlobalConfig) => HerdrSurface) {
  const read = () => !existsSync(join(runtime, 'managed.json')) &&
    (process.env.ANCHOR_CONFIG_DIR || runtime === join(homedir(), '.local', 'state', 'anchor')) ? loadGlobalConfig() : emptyGlobalConfig()
  const surface = (cfg: GlobalConfig) => terminal ? terminal(cfg) : createHerdrSurface(cfg.surface)
  return (cwd: string, socket: string): Managed => {
    function select(request: Partial<Profile>) {
      const cfg = read()
      const preset = request.preset ?? cfg.roles.mate
      const p = preset ? cfg.presets[preset] : undefined
      if (p && preset && (p.mode === 'interactive' || p.host === 'agy')) {
        const effort = p.host === 'agy' ? mapThinkingToAgyEffort(p.thinking, p.effort) : undefined
        const profile: Profile = { host: p.host, model: p.model, preset, launchMode: 'interactive',
          ...(p.thinking && { thinking: p.thinking }), ...(effort && { effort }) }
        check(p.mode !== 'headless' && (!p.tools || p.tools === 'coding') &&
          Object.entries(request).every(([key, v]) => profile[key as keyof Profile] === v), 'PRESET_CONFLICT')
        return { profile, cfg, p }
      }
      const driver = sdk(runtime)?.(cwd, socket)
      check(driver, Object.keys(cfg.presets).length ? 'PRESET_REQUIRED' : 'MANAGED_UNAVAILABLE')
      return { profile: driver.resolve(request), driver }
    }
    return {
      mode: 'managed',
      resolve: request => select(request).profile,
      async reconcile(saved) {
        const cfg = read()
        await reconcileTerminal(runtime, surface(cfg), cfg.surface.herdrSession ?? '', saved)
      },
      async prepare(intent, changed) {
        const choice = select(intent.profile)
        if (choice.driver) return choice.driver.prepare(intent, changed)
        const { cfg, p } = choice
        check(cfg.surface.terminal === 'herdr', 'MANAGED_UNAVAILABLE', 'Interactive preset needs Herdr. For manual relay use attach and target-side confirm.')
        // Injected terminal ports are isolated offline fixtures. Production never launches a live host without consent.
        check(terminal || (cfg.allowModelNetwork && process.env.ANCHOR_LIVE === '1' && process.env.PI_OFFLINE !== '1'),
          'MODEL_UNAVAILABLE', 'Interactive model network is disabled. No assignment was created.')
        return prepareTerminal(runtime, cwd, surface(cfg), cfg.surface.herdrSession ?? '', p, intent)
      },
    }
  }
}
