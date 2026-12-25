import type { AntigravityBridgeHandle } from './antigravity-bridge'
import type { CodexAppAdapterOptions } from './codex-app'
import type { AppProvisionInput, AppProvisionPort, DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, WakeJob } from '@/wire'
import { Effect } from 'effect'
import { Fault } from '@/wire'
import { makeAgyCliDeliveryPort } from './agy-cli'
import { makeAntigravityAppDeliveryPort, makeAntigravityAppProvisioner } from './antigravity-app'
import { makeCodexAppDeliveryPort, makeCodexAppProvisioner } from './codex-app'

export interface AppHostsOptions {
  readonly codex: CodexAppAdapterOptions
  readonly antigravityBridge?: AntigravityBridgeHandle | undefined
}

export interface HostDeliveryOptions extends AppHostsOptions {
  readonly herdrEnabled: boolean
  readonly herdrBin?: string | undefined
}

export function makeHostDeliveryPort(options: HostDeliveryOptions): DeliveryPort {
  const codex = makeCodexAppDeliveryPort(options.codex)
  const antigravity = makeAntigravityAppDeliveryPort(options.antigravityBridge)
  const agy = makeAgyCliDeliveryPort({
    runner: options.codex.runner,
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

export function makeAppProvisionPort(options: AppHostsOptions): AppProvisionPort {
  const codex = makeCodexAppProvisioner(options.codex)
  const antigravity = makeAntigravityAppProvisioner(options.antigravityBridge)

  return {
    prepare: (input: AppProvisionInput) => {
      if (input.preset.host === 'CodexApp')
        return codex.prepare(input)
      if (input.preset.host === 'AntigravityApp')
        return antigravity.prepare(input)
      return Effect.fail(Fault.make({
        code: 'INVALID_STATE',
        message: `Host ${input.preset.host} is not an App/GUI host.`,
      }))
    },
    abort: (binding: HostBinding) => {
      if (binding._tag === 'CodexApp')
        return codex.abort(binding)
      if (binding._tag === 'AntigravityApp')
        return antigravity.abort(binding)
      return Effect.void
    },
  }
}
