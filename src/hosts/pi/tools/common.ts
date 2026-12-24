import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { HttpClientError } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import type { Caller, DecisionDraft, Generation, MateId, WorkspaceId } from '@/wire'
import { Array, Clock, Effect, Option, Predicate, Random, Schema } from 'effect'
import { Type } from 'typebox'
import {
  AskId,
  ContinuitySummary,
  CoordId,
  DecisionId,
  DeliverId,
  DeliverRecipient,
  Fault,
  FollowupId,
  Generation as GenerationSchema,
  Id,
  makeScopedAnchorUdsClient,
  MateId as MateIdSchema,
  Nat,
  OpId,
  Text,
  TrackId,
} from '@/wire'

export type PiToolRole
  = | { readonly _tag: 'Firstmate', readonly leaseGen: Generation }
    | { readonly _tag: 'Mate', readonly mateId: MateId, readonly generation: Generation }
    | { readonly _tag: 'Observer' }

export interface RegisterPiToolsOptions {
  readonly pi: ExtensionAPI
  readonly mode?: 'firstmate' | 'mate' | 'all' | undefined
  readonly defaultActive?: boolean | undefined
  readonly getContext: () => Option.Option<{
    readonly socketPath: string
    readonly workspaceId: WorkspaceId
    readonly cwd: string
    readonly role: PiToolRole
  }>
  readonly isSessionActive?: (() => boolean) | undefined
  readonly runEffect: <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) => Promise<A>
}

const decodeOpId = Schema.decodeEffect(OpId)
export const decodeText = Schema.decodeEffect(Text)
export const decodeMateId = Schema.decodeEffect(MateIdSchema)
export const decodeTrackId = Schema.decodeEffect(TrackId)
export const decodeAskId = Schema.decodeEffect(AskId)
export const decodeFollowupId = Schema.decodeEffect(FollowupId)
export const decodeCoordId = Schema.decodeEffect(CoordId)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
export const decodeDeliverId = Schema.decodeEffect(DeliverId)
export const decodeDeliverRecipient = Schema.decodeUnknownEffect(DeliverRecipient)
export const decodeId = Schema.decodeEffect(Id)
export const decodeContinuity = Schema.decodeEffect(ContinuitySummary)
export const decodeGen = Schema.decodeEffect(GenerationSchema)
export const decodeNat = Schema.decodeEffect(Nat)

export const DecisionDraftTypeBox = Type.Object({
  decisionId: Type.String(),
  quote: Type.String(),
  heavy: Type.Boolean(),
  trackId: Type.Optional(Type.String()),
  mateId: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
  supersedes: Type.Optional(Type.String()),
})

export function makeToolOpId(verb: string) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const nonce = yield* Random.nextIntBetween(0, 1_679_616)
    return yield* decodeOpId(`pi-${verb}-${now}-${nonce.toString(36)}`).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
    )
  })
}

function callerForRole(role: PiToolRole): Caller | undefined {
  if (role._tag === 'Observer')
    return undefined
  return role._tag === 'Firstmate'
    ? { _tag: 'Firstmate', leaseGen: role.leaseGen }
    : { _tag: 'Mate', mateId: role.mateId, generation: role.generation }
}

export const decodeDecisionDraftParam = Effect.fn('hosts/pi/tools/decodeDecisionDraftParam')(function* (
  raw: Record<string, unknown>,
) {
  const decisionId = yield* decodeDecisionId(String(raw.decisionId ?? ''))
  const quote = yield* decodeText(String(raw.quote ?? ''))
  if (typeof raw.heavy !== 'boolean') {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: 'decision item requires boolean heavy.',
    })
  }
  const trackId = raw.trackId !== undefined
    ? yield* decodeTrackId(String(raw.trackId))
    : undefined
  const mateId = raw.mateId !== undefined
    ? yield* decodeMateId(String(raw.mateId))
    : undefined
  const note = raw.note !== undefined
    ? yield* decodeText(String(raw.note))
    : undefined
  const supersedes = raw.supersedes !== undefined
    ? yield* decodeDecisionId(String(raw.supersedes))
    : undefined
  const draft: DecisionDraft = {
    decisionId,
    quote,
    heavy: raw.heavy,
    ...(trackId !== undefined
      ? { trackId }
      : {}),
    ...(mateId !== undefined
      ? { mateId }
      : {}),
    ...(note !== undefined
      ? { note }
      : {}),
    ...(supersedes !== undefined
      ? { supersedes }
      : {}),
  }
  return draft
})

export const decodeDecisionDraftArray = Effect.fn('hosts/pi/tools/decodeDecisionDraftArray')(function* (
  raw: unknown,
) {
  if (!Array.isArray(raw))
    return undefined
  const items: Array<DecisionDraft> = []
  for (const item of raw) {
    if (!Predicate.isObject(item)) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: 'Each decision draft must be an object.',
      })
    }
    const draft = yield* decodeDecisionDraftParam(item as Record<string, unknown>)
    items.push(draft)
  }
  return items
})

function textResult(text: string) {
  return {
    content: [
      { type: 'text' as const, text },
    ],
    details: undefined,
  }
}

type ToolEffectError = Fault | Schema.SchemaError | HttpClientError.HttpClientError

export interface PiToolRegistry {
  readonly allowMate: boolean
  readonly allowFirstmate: boolean
  readonly options: RegisterPiToolsOptions
  readonly withClient: <A, E>(
    run: (
      client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>,
      ctx: { readonly workspaceId: WorkspaceId, readonly role: PiToolRole },
    ) => Effect.Effect<A, E>,
    requireWritable?: boolean,
  ) => Effect.Effect<A, E | Fault | HttpClientError.HttpClientError>
  readonly register: (
    name: string,
    label: string,
    description: string,
    parameters: ReturnType<typeof Type.Object>,
    handler: (params: Record<string, unknown>) => Effect.Effect<string, ToolEffectError, ChildProcessSpawner.ChildProcessSpawner>,
  ) => void
}

export function makePiToolRegistry(options: RegisterPiToolsOptions, registered: Array<string>): PiToolRegistry {
  const mode = options.mode ?? 'all'
  const { pi, getContext, runEffect } = options

  const withClient: PiToolRegistry['withClient'] = (run, requireWritable = true) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ctxOpt = getContext()
        if (Option.isNone(ctxOpt)) {
          return yield* Fault.make({
            code: 'UNAVAILABLE',
            message: 'Anchor Pi session is not currently bound to a workspace.',
          })
        }
        const ctx = ctxOpt.value
        if (requireWritable && ctx.role._tag === 'Observer') {
          return yield* Fault.make({
            code: 'FORBIDDEN',
            message: 'Anchor Pi session is running in read-only observer mode.',
          })
        }
        const caller = callerForRole(ctx.role)
        const client = yield* makeScopedAnchorUdsClient(
          caller !== undefined
            ? { socketPath: ctx.socketPath, caller }
            : { socketPath: ctx.socketPath },
        )
        return yield* run(client, { workspaceId: ctx.workspaceId, role: ctx.role })
      }),
    )

  const register: PiToolRegistry['register'] = (name, label, description, parameters, handler) => {
    registered.push(name)
    pi.registerTool({
      name,
      label,
      description,
      parameters,
      ...(options.defaultActive !== undefined
        ? { defaultActive: options.defaultActive }
        : {}),
      execute: (_id, params) =>
        runEffect(handler(params as Record<string, unknown>)).then(textResult),
    })
  }

  return {
    allowMate: mode === 'mate' || mode === 'all',
    allowFirstmate: mode === 'firstmate' || mode === 'all',
    options,
    withClient,
    register,
  }
}
