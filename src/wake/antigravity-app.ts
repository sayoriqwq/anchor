import type { DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding } from '@/wire'
import { Effect } from 'effect'

export function makeAntigravityAppDeliveryPort(): DeliveryPort {
  return {
    deliver: (binding: HostBinding) => {
      if (binding._tag !== 'AntigravityApp') {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `AntigravityApp adapter cannot deliver to binding ${binding._tag}.`,
        })
      }
      return Effect.succeed<DeliveryOutcome>({
        _tag: 'Relay',
        reason: `Antigravity App has no programmatic wake endpoint yet; copy wake content to conversation ${binding.conversationId}.`,
      })
    },
  }
}
