import type { CommandRunner } from './codex-app'
import type { DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, WakeJob } from '@/wire'
import { Effect } from 'effect'
import { makeAgyCliDeliveryPort } from './agy-cli'
import { makeAntigravityAppDeliveryPort } from './antigravity-app'
import { makeCodexAppDeliveryPort } from './codex-app'

export interface HostDeliveryOptions {
  readonly runner: CommandRunner
  readonly herdrEnabled: boolean
  readonly codexBin?: string | undefined
  readonly herdrBin?: string | undefined
}

export function makeHostDeliveryPort(options: HostDeliveryOptions): DeliveryPort {
  const codex = makeCodexAppDeliveryPort({
    runner: options.runner,
    codexBin: options.codexBin,
  })
  const antigravity = makeAntigravityAppDeliveryPort()
  const agy = makeAgyCliDeliveryPort({
    runner: options.runner,
    herdrEnabled: options.herdrEnabled,
    herdrBin: options.herdrBin,
  })

  return {
    deliver: (binding: HostBinding, job: WakeJob) => {
      switch (binding._tag) {
        case 'CodexApp':
          return codex.deliver(binding, job)
        case 'AntigravityApp':
          return antigravity.deliver(binding, job)
        case 'AgyCli':
          return agy.deliver(binding, job)
        case 'Pi':
          return Effect.succeed<DeliveryOutcome>({
            _tag: 'Relay',
            reason: `Pi session ${binding.sessionFile} is offline (online Pi consumes wakes via SSE).`,
          })
      }
    },
  }
}
