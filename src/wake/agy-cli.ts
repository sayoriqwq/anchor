import type { CommandRunner } from './codex-app'
import type { DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, WakeJob } from '@/wire'
import { Effect, String } from 'effect'
import { formatHostWakeEnvelope, RetryableDeliveryError } from '@/wire'

export interface AgyCliAdapterOptions {
  readonly runner: CommandRunner
  readonly herdrEnabled: boolean
  readonly herdrBin?: string | undefined
}

export function makeAgyCliDeliveryPort(options: AgyCliAdapterOptions): DeliveryPort {
  const herdrBin = options.herdrBin ?? 'herdr'
  return {
    deliver: (binding: HostBinding, job: WakeJob) => {
      if (binding._tag !== 'AgyCli') {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `AgyCli adapter cannot deliver to binding ${binding._tag}.`,
        })
      }
      if (!options.herdrEnabled) {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `Herdr container integration disabled; paste wake manually into AgyCli tab ${binding.herdrTabId}.`,
        })
      }
      const payload = formatHostWakeEnvelope(job, 'user-wrapped')
      return options
        .runner(herdrBin, [
          'pane',
          'send-text',
          '--pane',
          binding.herdrTabId,
          '--text',
          `${payload}\n`,
        ])
        .pipe(
          Effect.map((res): DeliveryOutcome => {
            if (res.exitCode === 0)
              return { _tag: 'Delivered' }
            const combined = String.trim(`${res.stdout}\n${res.stderr}`)
            if (/not\s+found|no\s+such\s+pane|closed/i.test(combined)) {
              return {
                _tag: 'Relay',
                reason: `AgyCli pane ${binding.herdrTabId} unavailable (${combined}).`,
              }
            }
            return {
              _tag: 'Unknown',
              reason: `Herdr pane send-text exited ${res.exitCode} without delivery confirmation: ${combined}`,
            }
          }),
          Effect.catch((err) => {
            if (err.code === 'ENOENT') {
              return Effect.succeed<DeliveryOutcome>({
                _tag: 'Relay',
                reason: `Herdr binary "${herdrBin}" not found (not sent).`,
              })
            }
            if (err.code === 'ECONNREFUSED' || err.code === 'EAGAIN') {
              return Effect.fail(
                RetryableDeliveryError.make({
                  reason: `Herdr socket temporarily unavailable before send (${err.code}): ${err.message}`,
                }),
              )
            }
            return Effect.succeed<DeliveryOutcome>({
              _tag: 'Unknown',
              reason: `Herdr pane send-text interrupted: ${err.message}`,
            })
          }),
        )
    },
  }
}
