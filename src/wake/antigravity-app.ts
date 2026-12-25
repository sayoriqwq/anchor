import type { AntigravityBridgeHandle } from './antigravity-bridge'
import type { AppProvisionInput, AppProvisionPort, DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, PresetModelSnapshot, WakeJob } from '@/wire'
import { Effect, Schema, String as Str } from 'effect'
import { Fault, Text } from '@/wire'

const decodeText = Schema.decodeEffect(Text)
const TIER_ALIASES = new Set(['flash_lite', 'flash', 'pro'])

function resolveAntigravityModel(preset: PresetModelSnapshot): string | undefined {
  if (preset.model === undefined)
    return undefined
  const model = Str.trim(preset.model)
  if (model.length === 0)
    return undefined
  if (TIER_ALIASES.has(model) || preset.thinkingLevel === undefined)
    return model
  const suffix = `-${Str.trim(preset.thinkingLevel)}`
  return Str.endsWith(suffix)(model)
    ? model
    : `${model}${suffix}`
}

export function makeAntigravityAppDeliveryPort(bridge?: AntigravityBridgeHandle | undefined): DeliveryPort {
  return {
    deliver: (binding: HostBinding, job: WakeJob) => {
      if (binding._tag !== 'AntigravityApp') {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `AntigravityApp adapter cannot deliver to binding ${binding._tag}.`,
        })
      }
      if (bridge === undefined) {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `Antigravity App bridge is not configured; copy wake content to conversation ${binding.conversationId}.`,
        })
      }
      return bridge.deliverWake({
        conversationId: binding.conversationId,
        wakeId: job.wakeId,
        causeTag: job.cause._tag,
        authority: job.authority ?? 'context-only',
        urgent: job.urgent,
        body: job.message,
      })
    },
  }
}

export function makeAntigravityAppProvisioner(
  bridge?: AntigravityBridgeHandle | undefined,
): AppProvisionPort {
  return {
    prepare: (input: AppProvisionInput) => {
      if (bridge === undefined) {
        return Effect.fail(Fault.make({
          code: 'UNAVAILABLE',
          message: 'Antigravity App bridge is not configured on Anchor daemon.',
        }))
      }
      const modelRaw = resolveAntigravityModel(input.preset)
      return Effect.gen(function* () {
        const workspaceRoot = yield* decodeText(input.workspaceRoot).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const title = yield* decodeText(input.title).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const model = modelRaw !== undefined
          ? yield* decodeText(modelRaw).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          : undefined
        const tagBase = yield* decodeText('anchor-mate').pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const tagMate = yield* decodeText(`mate:${input.mateId}`).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const tagWs = yield* decodeText(`workspace:${input.workspaceId}`).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const created = yield* bridge.createConversation({
          workspaceRoot,
          title,
          ...(model !== undefined
            ? { model }
            : {}),
          tags: [tagBase, tagWs, tagMate],
        })
        return {
          _tag: 'AntigravityApp' as const,
          conversationId: created.conversationId,
          workspace: workspaceRoot,
        }
      })
    },

    abort: (binding: HostBinding) => {
      if (binding._tag !== 'AntigravityApp' || bridge === undefined)
        return Effect.void
      return bridge.deleteConversation(binding.conversationId)
    },
  }
}
