import type {
  AnchorSseEvent,
  Generation,
  MateId,
  Text,
  WakeId,
  WakeJob,
  WorkspaceId,
} from '@/wire'
import { Duration, Effect, Option, Predicate, Schedule, Schema, Stream } from 'effect'
import { HttpClientError } from 'effect/http'
import {
  Fault,
  formatHostWakeEnvelope,
  Generation as GenerationSchema,
  makeScopedAnchorUdsClient,
  MateId as MateIdSchema,
  OpId,
  Text as TextSchema,
  WakeId as WakeIdSchema,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'

export const ANCHOR_WAKE_CUSTOM_TYPE = 'anchor-wake' as const

export interface PiCustomMessage {
  readonly customType: string
  readonly content: string
  readonly display: boolean
  readonly details?: unknown
}

export interface PiSendMessageOptions {
  readonly triggerTurn?: boolean
  readonly deliverAs?: 'steer' | 'followUp' | 'nextTurn'
}

export interface PiWakeHost {
  readonly appendEntry: (customType: string, data?: unknown) => void
  readonly sendMessage: (message: PiCustomMessage, options?: PiSendMessageOptions) => void
  readonly getSessionEntries: () => ReadonlyArray<unknown>
}

const PersistedMateWakeEntrySchema = Schema.Struct({
  type: Schema.Literal('custom'),
  customType: Schema.Literal(ANCHOR_WAKE_CUSTOM_TYPE),
  data: Schema.Struct({
    workspaceId: WorkspaceIdSchema,
    mateId: MateIdSchema,
    generation: GenerationSchema,
    wakeId: WakeIdSchema,
  }),
})

const PersistedFirstmateWakeEntrySchema = Schema.Struct({
  type: Schema.Literal('custom'),
  customType: Schema.Literal(ANCHOR_WAKE_CUSTOM_TYPE),
  data: Schema.Struct({
    workspaceId: WorkspaceIdSchema,
    role: Schema.Literal('firstmate'),
    leaseGen: GenerationSchema,
    wakeId: WakeIdSchema,
  }),
})

const decodeMateWakeEntry = Schema.decodeUnknownOption(PersistedMateWakeEntrySchema)
const decodeFirstmateWakeEntry = Schema.decodeUnknownOption(PersistedFirstmateWakeEntrySchema)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(TextSchema)

function mateWakeDedupKey(
  workspaceId: WorkspaceId,
  mateId: MateId,
  generation: Generation,
  wakeId: WakeId,
): string {
  return `${workspaceId}:${mateId}:${generation}:${wakeId}`
}

function firstmateWakeDedupKey(
  workspaceId: WorkspaceId,
  leaseGen: Generation,
  wakeId: WakeId,
): string {
  return `${workspaceId}:firstmate:${leaseGen}:${wakeId}`
}

const STREAM_DISCONNECT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ENETRESET',
  'EHOSTUNREACH',
  'ENOTCONN',
  'EOF',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SOCKET_CLOSED',
  'ERR_HTTP2_STREAM_ERROR',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'ABORT_ERR',
])

function isStreamDisconnectCause(cause: unknown): boolean {
  let current: unknown = cause
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    if (Schema.isSchemaError(current) || current instanceof SyntaxError)
      return false
    if (Predicate.isObject(current)) {
      if ('code' in current && typeof current.code === 'string' && STREAM_DISCONNECT_CODES.has(current.code))
        return true
      if ('name' in current && current.name === 'AbortError')
        return true
      if ('message' in current && current.message === 'aborted')
        return true
      current = 'cause' in current
        ? current.cause
        : undefined
    }
    else {
      break
    }
  }
  return false
}

const isFault = Schema.is(Fault)

export function mapPiClientError(label: string) {
  return (err: unknown): Fault => {
    if (isFault(err))
      return err
    if (HttpClientError.isHttpClientError(err)) {
      if (err.reason._tag === 'TransportError')
        return Fault.make({ code: 'UNAVAILABLE', message: `${label}: ${err.message}` })
      if (err.reason._tag === 'StatusCodeError' && err.reason.response.status >= 500)
        return Fault.make({ code: 'UNAVAILABLE', message: `${label}: ${err.message}` })
      if (
        err.reason._tag === 'DecodeError'
        && err.reason.description === undefined
        && isStreamDisconnectCause(err.reason.cause)
      ) {
        return Fault.make({ code: 'UNAVAILABLE', message: `${label}: ${err.message}` })
      }
      return Fault.make({ code: 'INVALID_STATE', message: `${label}: ${err.message}` })
    }
    if (Schema.isSchemaError(err))
      return Fault.make({ code: 'INVALID_STATE', message: `${label}: ${err.message}` })
    return Fault.make({ code: 'INTERNAL', message: `${label}: ${String(err)}` })
  }
}

export function hydrateSeenWakeKeys(entries: ReadonlyArray<unknown>): Set<string> {
  const seen = new Set<string>()
  for (const entry of entries) {
    const mateParsed = decodeMateWakeEntry(entry)
    if (Option.isSome(mateParsed)) {
      const { workspaceId, mateId, generation, wakeId } = mateParsed.value.data
      seen.add(mateWakeDedupKey(workspaceId, mateId, generation, wakeId))
      continue
    }
    const fmParsed = decodeFirstmateWakeEntry(entry)
    if (Option.isSome(fmParsed)) {
      const { workspaceId, leaseGen, wakeId } = fmParsed.value.data
      seen.add(firstmateWakeDedupKey(workspaceId, leaseGen, wakeId))
    }
  }
  return seen
}

export interface PiWakeConsumerOptions {
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot?: string | undefined
  readonly mateId: MateId
  readonly generation: Generation
  readonly sessionFile: Text
  readonly host: PiWakeHost
  readonly autoReconnect?: boolean | undefined
  readonly onConnected?: ((revision: number) => Effect.Effect<void>) | undefined
  readonly onWakeInjected?: ((job: WakeJob) => Effect.Effect<void>) | undefined
  readonly beforeAck?: ((job: WakeJob) => Effect.Effect<void, Fault>) | undefined
}

export interface PiFirstmateWakeConsumerOptions {
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot?: string | undefined
  readonly leaseGen: Generation
  readonly host: PiWakeHost
  readonly autoReconnect?: boolean | undefined
  readonly onConnected?: ((revision: number) => Effect.Effect<void>) | undefined
  readonly onWakeInjected?: ((job: WakeJob) => Effect.Effect<void>) | undefined
  readonly onNudge?: ((batch: Extract<AnchorSseEvent, { readonly _tag: 'NudgeBatch' }>) => Effect.Effect<void>) | undefined
}

export const deliverWakeToPiHost = Effect.fn('hosts/pi/wake-consumer/deliverWakeToPiHost')(function* (input: {
  readonly host: PiWakeHost
  readonly seen: Set<string>
  readonly workspaceId: WorkspaceId
  readonly mateId: MateId
  readonly generation: Generation
  readonly job: WakeJob
  readonly ackWakeDone: (wakeId: WakeId) => Effect.Effect<void, Fault>
  readonly onWakeInjected?: ((job: WakeJob) => Effect.Effect<void>) | undefined
  readonly beforeAck?: ((job: WakeJob) => Effect.Effect<void, Fault>) | undefined
}) {
  if (
    input.job.target._tag !== 'Mate'
    || input.job.target.mateId !== input.mateId
    || input.job.target.generation !== input.generation
  ) {
    return yield* Fault.make({
      code: 'STALE_GENERATION',
      message: `Wake ${input.job.wakeId} target does not match mate ${input.mateId} generation ${input.generation}.`,
    })
  }

  const key = mateWakeDedupKey(input.workspaceId, input.mateId, input.generation, input.job.wakeId)
  if (input.seen.has(key)) {
    if (input.beforeAck !== undefined)
      yield* input.beforeAck(input.job)
    yield* input.ackWakeDone(input.job.wakeId)
    return false
  }

  yield* Effect.try({
    try: () =>
      input.host.appendEntry(ANCHOR_WAKE_CUSTOM_TYPE, {
        workspaceId: input.workspaceId,
        wakeId: input.job.wakeId,
        mateId: input.mateId,
        generation: input.generation,
      }),
    catch: err => Fault.make({ code: 'INTERNAL', message: `pi.appendEntry failed: ${String(err)}` }),
  })
  input.seen.add(key)

  yield* Effect.try({
    try: () =>
      input.host.sendMessage(
        {
          customType: ANCHOR_WAKE_CUSTOM_TYPE,
          content: formatHostWakeEnvelope(input.job, 'host-system'),
          display: true,
          details: {
            workspaceId: input.workspaceId,
            wakeId: input.job.wakeId,
            mateId: input.mateId,
            generation: input.generation,
            urgent: input.job.urgent,
          },
        },
        {
          triggerTurn: true,
          deliverAs: input.job.urgent ? 'steer' : 'followUp',
        },
      ),
    catch: err => Fault.make({ code: 'INTERNAL', message: `pi.sendMessage failed: ${String(err)}` }),
  })

  if (input.onWakeInjected !== undefined)
    yield* input.onWakeInjected(input.job)
  if (input.beforeAck !== undefined)
    yield* input.beforeAck(input.job)
  yield* input.ackWakeDone(input.job.wakeId)
  return true
})

const deliverFirstmateWakeToPiHost = Effect.fn('hosts/pi/wake-consumer/deliverFirstmateWakeToPiHost')(function* (input: {
  readonly host: PiWakeHost
  readonly seen: Set<string>
  readonly workspaceId: WorkspaceId
  readonly leaseGen: Generation
  readonly job: WakeJob
  readonly ackWakeDone: (wakeId: WakeId) => Effect.Effect<void, Fault>
  readonly onWakeInjected?: ((job: WakeJob) => Effect.Effect<void>) | undefined
}) {
  if (input.job.target._tag !== 'Firstmate' || input.job.target.leaseGen !== input.leaseGen) {
    return yield* Fault.make({
      code: 'STALE_GENERATION',
      message: `Wake ${input.job.wakeId} target does not match Firstmate leaseGen ${input.leaseGen}.`,
    })
  }
  const key = firstmateWakeDedupKey(input.workspaceId, input.leaseGen, input.job.wakeId)
  if (input.seen.has(key)) {
    yield* input.ackWakeDone(input.job.wakeId)
    return false
  }
  yield* Effect.try({
    try: () =>
      input.host.appendEntry(ANCHOR_WAKE_CUSTOM_TYPE, {
        workspaceId: input.workspaceId,
        role: 'firstmate',
        leaseGen: input.leaseGen,
        wakeId: input.job.wakeId,
      }),
    catch: err => Fault.make({ code: 'INTERNAL', message: `pi.appendEntry failed: ${String(err)}` }),
  })
  input.seen.add(key)

  yield* Effect.try({
    try: () =>
      input.host.sendMessage(
        {
          customType: ANCHOR_WAKE_CUSTOM_TYPE,
          content: formatHostWakeEnvelope(input.job, 'host-system'),
          display: true,
          details: {
            workspaceId: input.workspaceId,
            role: 'firstmate',
            leaseGen: input.leaseGen,
            wakeId: input.job.wakeId,
            urgent: input.job.urgent,
          },
        },
        {
          triggerTurn: true,
          deliverAs: input.job.urgent ? 'steer' : 'followUp',
        },
      ),
    catch: err => Fault.make({ code: 'INTERNAL', message: `pi.sendMessage failed: ${String(err)}` }),
  })

  if (input.onWakeInjected !== undefined)
    yield* input.onWakeInjected(input.job)
  yield* input.ackWakeDone(input.job.wakeId)
  return true
})

const reconnectSchedule = Schedule.exponential('100 millis').pipe(
  Schedule.modifyDelay(meta => Effect.succeed(Duration.min(meta.duration, Duration.seconds(2)))),
)

export const runPiWakeSubscription = Effect.fn('hosts/pi/wake-consumer/runPiWakeSubscription')(function* (
  options: PiWakeConsumerOptions,
) {
  const seen = hydrateSeenWakeKeys(options.host.getSessionEntries())

  const runOnce = Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeScopedAnchorUdsClient({
        socketPath: options.socketPath,
        caller: {
          _tag: 'Mate',
          mateId: options.mateId,
          generation: options.generation,
        },
      })

      if (options.workspaceRoot !== undefined) {
        const rootPath = yield* decodeText(options.workspaceRoot).pipe(
          Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
        )
        const opened = yield* client.rest
          .workspaceOpen({
            payload: { rootPath },
          })
          .pipe(Effect.mapError(mapPiClientError('workspace.open failed')))
        if (opened.workspaceId !== options.workspaceId) {
          return yield* Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Workspace root ${options.workspaceRoot} belongs to ${opened.workspaceId}, not ${options.workspaceId}.`,
          })
        }
      }

      const ackWakeDone = Effect.fn('hosts/pi/wake-consumer/ackWakeDone')(function* (wakeId: WakeId) {
        const opId = yield* decodeOpId(`wake-done:${wakeId}`).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        yield* client.rest
          .wakeDone({
            params: { workspaceId: options.workspaceId },
            payload: { opId, wakeId },
          })
          .pipe(Effect.mapError(mapPiClientError('wake.done transport error')))
      })

      const handleEvent = Effect.fn('hosts/pi/wake-consumer/handleEvent')(function* (event: AnchorSseEvent) {
        switch (event._tag) {
          case 'Connected':
            if (options.onConnected !== undefined)
              yield* options.onConnected(event.revision)
            return
          case 'Invalidated':
          case 'NudgeBatch':
            return
          case 'WakeDispatch':
            if (event.workspaceId !== options.workspaceId)
              return
            yield* deliverWakeToPiHost({
              host: options.host,
              seen,
              workspaceId: options.workspaceId,
              mateId: options.mateId,
              generation: options.generation,
              job: event.job,
              ackWakeDone,
              onWakeInjected: options.onWakeInjected,
              beforeAck: options.beforeAck,
            })
        }
      })

      const stream = yield* client.events
        .subscribe({
          params: { workspaceId: options.workspaceId },
          query: {
            role: 'mate' as const,
            mateId: options.mateId,
            generation: options.generation,
            sessionFile: options.sessionFile,
          },
        })
        .pipe(Effect.mapError(mapPiClientError('SSE connect failed')))

      yield* Stream.runForEach(stream, handleEvent).pipe(
        Effect.mapError(mapPiClientError('SSE stream error')),
      )
    }),
  )

  if (options.autoReconnect === true) {
    return yield* runOnce.pipe(
      Effect.andThen(
        Effect.fail(
          Fault.make({ code: 'UNAVAILABLE', message: 'SSE stream closed by server; reconnecting.' }),
        ),
      ),
      Effect.tapError(err =>
        Effect.logWarning(`Anchor Pi wake subscription disconnected (${err.code}): ${err.message}`)),
      Effect.retry({
        while: err => err.code === 'UNAVAILABLE',
        schedule: reconnectSchedule,
      }),
    )
  }
  else {
    yield* runOnce
  }
})

export const runPiFirstmateWakeSubscription = Effect.fn('hosts/pi/wake-consumer/runPiFirstmateWakeSubscription')(function* (
  options: PiFirstmateWakeConsumerOptions,
) {
  const seen = hydrateSeenWakeKeys(options.host.getSessionEntries())

  const runOnce = Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeScopedAnchorUdsClient({
        socketPath: options.socketPath,
        caller: { _tag: 'Firstmate', leaseGen: options.leaseGen },
      })

      if (options.workspaceRoot !== undefined) {
        const rootPath = yield* decodeText(options.workspaceRoot).pipe(
          Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
        )
        const opened = yield* client.rest
          .workspaceOpen({
            payload: { rootPath },
          })
          .pipe(Effect.mapError(mapPiClientError('workspace.open failed')))
        if (opened.workspaceId !== options.workspaceId) {
          return yield* Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Workspace root ${options.workspaceRoot} belongs to ${opened.workspaceId}, not ${options.workspaceId}.`,
          })
        }
      }

      const ackWakeDone = Effect.fn('hosts/pi/wake-consumer/ackFirstmateWakeDone')(function* (wakeId: WakeId) {
        const opId = yield* decodeOpId(`fm-wake-done:${wakeId}`).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        yield* client.rest
          .wakeDone({
            params: { workspaceId: options.workspaceId },
            payload: { opId, wakeId },
          })
          .pipe(Effect.mapError(mapPiClientError('wake.done transport error')))
      })

      const stream = yield* client.events
        .subscribe({
          params: { workspaceId: options.workspaceId },
          query: { role: 'firstmate' as const },
        })
        .pipe(Effect.mapError(mapPiClientError('Firstmate SSE connect failed')))

      yield* Stream.runForEach(stream, (event) => {
        switch (event._tag) {
          case 'Connected':
            return options.onConnected !== undefined
              ? options.onConnected(event.revision)
              : Effect.void
          case 'Invalidated':
            return Effect.void
          case 'NudgeBatch':
            return event.workspaceId === options.workspaceId && options.onNudge !== undefined
              ? options.onNudge(event)
              : Effect.void
          case 'WakeDispatch':
            return event.workspaceId === options.workspaceId
              ? deliverFirstmateWakeToPiHost({
                  host: options.host,
                  seen,
                  workspaceId: options.workspaceId,
                  leaseGen: options.leaseGen,
                  job: event.job,
                  ackWakeDone,
                  onWakeInjected: options.onWakeInjected,
                }).pipe(Effect.as(undefined))
              : Effect.void
        }
      }).pipe(Effect.mapError(mapPiClientError('Firstmate SSE stream error')))
    }),
  )

  if (options.autoReconnect === true) {
    return yield* runOnce.pipe(
      Effect.andThen(
        Effect.fail(
          Fault.make({ code: 'UNAVAILABLE', message: 'Firstmate SSE closed by server; reconnecting.' }),
        ),
      ),
      Effect.tapError(err =>
        Effect.logWarning(`Anchor Firstmate SSE disconnected (${err.code}): ${err.message}`)),
      Effect.retry({
        while: err => err.code === 'UNAVAILABLE',
        schedule: reconnectSchedule,
      }),
    )
  }
  else {
    yield* runOnce
  }
})
