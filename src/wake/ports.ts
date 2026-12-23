import type { DispatchInput, Fault, HostBinding, ManagedCliHandle, RetryableDeliveryError, WakeJob } from '@/wire'
import { Effect, Schedule } from 'effect'

export type DeliveryOutcome
  = | { readonly _tag: 'Delivered' }
    | { readonly _tag: 'Unknown', readonly reason: string, readonly queueId?: string | undefined }
    | { readonly _tag: 'Relay', readonly reason: string }

export interface DeliveryPort {
  readonly deliver: (
    binding: HostBinding,
    job: WakeJob,
  ) => Effect.Effect<DeliveryOutcome, RetryableDeliveryError>
}

export interface ManagedLifecyclePort {
  readonly prepare: (input: DispatchInput) => Effect.Effect<ManagedCliHandle, Fault>
  readonly resume: (handle: ManagedCliHandle) => Effect.Effect<ManagedCliHandle, Fault>
  readonly release: (handle: ManagedCliHandle) => Effect.Effect<void, Fault>
}

export function deliverWithBoundedRetry(
  port: DeliveryPort,
  binding: HostBinding,
  job: WakeJob,
  options?: { readonly retries?: number | undefined },
): Effect.Effect<DeliveryOutcome, RetryableDeliveryError> {
  const times = options?.retries ?? 2
  return port.deliver(binding, job).pipe(
    Effect.retry({
      times,
      schedule: Schedule.exponential('50 millis'),
    }),
  )
}
