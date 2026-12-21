// The daemon composition root is the only selector. Re-read private settings per new launch, not per workspace.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Managed, Profile } from '../core/transport.js'
import { decode, requireThat as check } from '../wire/schema.js'
import { AgyEffortLevel, emptyGlobalConfig, loadGlobalConfig, mapThinkingToAgyEffort, ThinkingLevel, type GlobalConfig } from '../surface/config.js'
import { createHerdrSurface, type HerdrSurface } from '../surface/herdr.js'
import { prepareTerminal, reconcileTerminal } from './interactive.js'
import { configured as sdk } from './pi.js'

// Interactive agents use the explicitly selected terminal host, not the SDK's model transport.
// Unset is legacy interactive behavior, not permission to send a headless model request.
export function interactiveEnabled(cfg: GlobalConfig, env: NodeJS.ProcessEnv) {
  return cfg.surface.terminal === 'herdr' && cfg.allowModelNetwork !== false && env.ANCHOR_LIVE === '1' && env.PI_OFFLINE !== '1'
}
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
        const requested = request.thinking ? decode(ThinkingLevel)(request.thinking) : undefined
        const explicit = request.effort ? decode(AgyEffortLevel)(request.effort) : undefined
        check(!explicit || (p.host === 'agy' && (!requested || mapThinkingToAgyEffort(requested) === explicit)), 'PRESET_CONFLICT')
        const thinking = requested ?? (explicit || (p.host === 'agy' && p.effort) ? undefined : p.thinking)
        const effort = p.host === 'agy' ? explicit ?? mapThinkingToAgyEffort(thinking, requested ? undefined : p.effort) : undefined
        const profile: Profile = { host: p.host, model: p.model, preset, launchMode: 'interactive',
          ...(thinking && { thinking }), ...(effort && { effort }) }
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
      async reconcile(saved, resourceId) {
        const cfg = read()
        const adapter = cfg.surface.terminal === 'herdr' ? surface(cfg) : createHerdrSurface(cfg.surface)
        await reconcileTerminal(runtime, adapter, cfg.surface.herdrSession ?? '', saved, resourceId)
      },
      async prepare(intent, changed) {
        const choice = select(intent.profile)
        if (choice.driver) return choice.driver.prepare(intent, changed)
        const { cfg, p } = choice
        check(cfg.surface.terminal === 'herdr', 'MANAGED_UNAVAILABLE', 'Interactive preset needs Herdr. For manual relay use attach and target-side confirm.')
        // An injected protocol fixture cannot start an agent. An explicit off still overrides the preset.
        check((terminal && cfg.allowModelNetwork !== false) || interactiveEnabled(cfg, process.env),
          'MODEL_UNAVAILABLE', 'Interactive model network is disabled. No assignment was created.')
        return prepareTerminal(runtime, cwd, surface(cfg), cfg.surface.herdrSession ?? '', p, intent, () => {
          const current = read()
          return current.surface.terminal === 'herdr' && current.surface.herdrSession === cfg.surface.herdrSession
            ? current.allowModelNetwork === false ? 'inspect-only' : 'enabled' : 'disabled'
        }, unreleased => changed({ unreleased }))
      },
    }
  }
}
