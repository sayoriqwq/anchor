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
import { runWithAutoBackground } from './bg-command'

export type PiToolRole
  = | { readonly _tag: 'Firstmate', readonly leaseGen: Generation }
    | { readonly _tag: 'Mate', readonly mateId: MateId, readonly generation: Generation }
    | { readonly _tag: 'Observer' }

export interface RegisterPiToolsOptions {
  readonly pi: ExtensionAPI
  readonly mode?: 'firstmate' | 'mate' | 'all' | undefined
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
const decodeText = Schema.decodeEffect(Text)
const decodeMateId = Schema.decodeEffect(MateIdSchema)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeAskId = Schema.decodeEffect(AskId)
const decodeFollowupId = Schema.decodeEffect(FollowupId)
const decodeCoordId = Schema.decodeEffect(CoordId)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeDeliverId = Schema.decodeEffect(DeliverId)
const decodeDeliverRecipient = Schema.decodeUnknownEffect(DeliverRecipient)
const decodeId = Schema.decodeEffect(Id)
const decodeContinuity = Schema.decodeEffect(ContinuitySummary)
const decodeGen = Schema.decodeEffect(GenerationSchema)
const decodeNat = Schema.decodeEffect(Nat)

function makeToolOpId(verb: string) {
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

const decodeDecisionDraftParam = Effect.fn('hosts/pi/tools/decodeDecisionDraftParam')(function* (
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

const decodeDecisionDraftArray = Effect.fn('hosts/pi/tools/decodeDecisionDraftArray')(function* (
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

const DecisionDraftTypeBox = Type.Object({
  decisionId: Type.String(),
  quote: Type.String(),
  heavy: Type.Boolean(),
  trackId: Type.Optional(Type.String()),
  mateId: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
  supersedes: Type.Optional(Type.String()),
})

function textResult(text: string) {
  return {
    content: [
      { type: 'text' as const, text },
    ],
    details: undefined,
  }
}

export function registerAnchorPiTools(options: RegisterPiToolsOptions): ReadonlyArray<string> {
  const registered: Array<string> = []
  const { pi, getContext, runEffect } = options
  const mode = options.mode ?? 'all'
  const allowMate = mode === 'mate' || mode === 'all'
  const allowFirstmate = mode === 'firstmate' || mode === 'all'

  const withClient = <A, E>(
    run: (
      client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>,
      ctx: { readonly workspaceId: WorkspaceId, readonly role: PiToolRole },
    ) => Effect.Effect<A, E>,
    requireWritable = true,
  ) =>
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

  type ToolEffectError = Fault | Schema.SchemaError | HttpClientError.HttpClientError

  const register = (
    name: string,
    label: string,
    description: string,
    parameters: ReturnType<typeof Type.Object>,
    handler: (params: Record<string, unknown>) => Effect.Effect<string, ToolEffectError, ChildProcessSpawner.ChildProcessSpawner>,
  ) => {
    registered.push(name)
    pi.registerTool({
      name,
      label,
      description,
      parameters,
      execute: (_id, params) =>
        runEffect(handler(params as Record<string, unknown>)).then(textResult),
    })
  }

  register(
    'anchor_view',
    'Anchor View',
    'Inspect current workspace mates, tracks, inbox, waiting obligations, and notices.',
    Type.Object({}),
    () =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const v = yield* client.rest.view({
            params: { workspaceId: ctx.workspaceId },
          })
          return `workspace=${v.workspaceId} rev=${v.revision} mates=${v.mates.length} inbox=${v.inbox.length} waiting=${v.waiting.length} delivers=${v.delivers.length} reworks=${v.reworkObligations.length}`
        }), false),
  )

  if (allowMate) {
    register(
      'anchor_mate_update',
      'Anchor Mate Continuity Update',
      'Update own Mate lightweight continuity summary and whitebox refs.',
      Type.Object({
        summary: Type.String(),
        refs: Type.Optional(Type.Array(Type.String())),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            if (ctx.role._tag !== 'Mate')
              return yield* Fault.make({ code: 'FORBIDDEN', message: 'anchor_mate_update is for Mate sessions.' })
            const opId = yield* makeToolOpId('mate-update')
            const summary = yield* decodeContinuity(String(params.summary))
            const refsRaw = Array.isArray(params.refs)
              ? params.refs
              : []
            const refs = yield* Effect.forEach(refsRaw, r => decodeText(String(r)))
            const res = yield* client.rest.mateUpdate({
              params: { workspaceId: ctx.workspaceId, mateId: ctx.role.mateId },
              payload: {
                opId,
                continuity: { summary, refs },
              },
            })
            return `updated continuity for mate=${res.mate.mateId} rev=${res.revision}`
          })),
    )
  }

  register(
    'anchor_track_summary',
    'Anchor Track Summary',
    'Update one-line current status summary on active Track.',
    Type.Object({
      trackId: Type.String(),
      summary: Type.String(),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('track-summary')
          const trackId = yield* decodeTrackId(String(params.trackId))
          const summary = yield* decodeText(String(params.summary))
          const res = yield* client.rest.trackSummary({
            params: { workspaceId: ctx.workspaceId, trackId },
            payload: { opId, summary },
          })
          return `summary updated track=${res.track.trackId} rev=${res.revision}`
        })),
  )

  register(
    'anchor_ask_open',
    'Anchor Ask User',
    'Open an Ask addressed to user (never to another Mate).',
    Type.Object({
      askId: Type.String(),
      question: Type.String(),
      trackId: Type.Optional(Type.String()),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('ask-open')
          const askId = yield* decodeAskId(String(params.askId))
          const question = yield* decodeText(String(params.question))
          const trackId = params.trackId !== undefined
            ? yield* decodeTrackId(String(params.trackId))
            : undefined
          const res = yield* client.rest.askOpen({
            params: { workspaceId: ctx.workspaceId },
            payload: {
              opId,
              askId,
              question,
              ...(trackId !== undefined
                ? { trackId }
                : {}),
            },
          })
          return `ask opened id=${res.ask.askId} v=${res.ask.version} rev=${res.revision}`
        })),
  )

  register(
    'anchor_ask_reply',
    'Anchor Ask Reply (with Quote Echo)',
    'Record user reply to an Ask with verbatim user quote, optional followup, and optional atomic decisions.',
    Type.Object({
      askId: Type.String(),
      expectedVersion: Type.Number(),
      quote: Type.String(),
      origin: Type.Optional(Type.String()),
      selectedOptionId: Type.Optional(Type.String()),
      followupId: Type.Optional(Type.String()),
      followupSummary: Type.Optional(Type.String()),
      decisions: Type.Optional(Type.Array(DecisionDraftTypeBox)),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('ask-reply')
          const askId = yield* decodeAskId(String(params.askId))
          const expectedVersion = yield* decodeGen(Number(params.expectedVersion))
          const quote = yield* decodeText(String(params.quote))
          const origin = params.origin !== undefined
            ? yield* decodeText(String(params.origin))
            : undefined
          const selectedOptionId = params.selectedOptionId !== undefined
            ? yield* decodeId(String(params.selectedOptionId))
            : undefined
          const hasFId = params.followupId !== undefined
          const hasFSum = params.followupSummary !== undefined
          if (hasFId !== hasFSum) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'followupId and followupSummary must be provided together.',
            })
          }
          const followups = hasFId && hasFSum
            ? [
                {
                  followupId: yield* decodeFollowupId(String(params.followupId)),
                  summary: yield* decodeText(String(params.followupSummary)),
                },
              ]
            : undefined
          const decisions = yield* decodeDecisionDraftArray(params.decisions)
          const res = yield* client.rest.askReply({
            params: { workspaceId: ctx.workspaceId, askId },
            payload: {
              opId,
              expectedVersion,
              quote,
              ...(origin !== undefined
                ? { origin }
                : {}),
              ...(selectedOptionId !== undefined
                ? { selectedOptionId }
                : {}),
              ...(followups !== undefined
                ? { followups }
                : {}),
              ...(decisions !== undefined && decisions.length > 0
                ? { decisions }
                : {}),
            },
          })
          return `[Quote Echo · ask=${res.ask.askId}] User said: "${quote}" (followups=${res.followups.length}, decisions=${res.decisions.length}, rev=${res.revision})`
        })),
  )

  register(
    'anchor_ask_reopen',
    'Anchor Reopen Ask',
    'Reopen a previously answered Ask with a bumped version.',
    Type.Object({
      askId: Type.String(),
      reason: Type.String(),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('ask-reopen')
          const askId = yield* decodeAskId(String(params.askId))
          const reason = yield* decodeText(String(params.reason))
          const res = yield* client.rest.askReopen({
            params: { workspaceId: ctx.workspaceId, askId },
            payload: { opId, reason },
          })
          return `ask reopened id=${res.ask.askId} v=${res.ask.version} rev=${res.revision}`
        })),
  )

  register(
    'anchor_followup_update',
    'Anchor Update Followup',
    'Update Followup progress or resolve it with disposition and optional links.',
    Type.Object({
      followupId: Type.String(),
      status: Type.Union([
        Type.Literal('in_progress'),
        Type.Literal('resolved'),
      ]),
      disposition: Type.Optional(Type.String()),
      linkedCoordId: Type.Optional(Type.String()),
      linkedDeliverId: Type.Optional(Type.String()),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('followup-upd')
          const followupId = yield* decodeFollowupId(String(params.followupId))
          if (params.status !== 'in_progress' && params.status !== 'resolved') {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'followup status must be "in_progress" or "resolved".',
            })
          }
          const disposition = params.disposition !== undefined
            ? yield* decodeText(String(params.disposition))
            : undefined
          const linkedCoordId = params.linkedCoordId !== undefined
            ? yield* decodeCoordId(String(params.linkedCoordId))
            : undefined
          const linkedDeliverId = params.linkedDeliverId !== undefined
            ? yield* decodeId(String(params.linkedDeliverId))
            : undefined
          const res = yield* client.rest.followupUpdate({
            params: { workspaceId: ctx.workspaceId, followupId },
            payload: {
              opId,
              status: params.status,
              ...(disposition !== undefined
                ? { disposition }
                : {}),
              ...(linkedCoordId !== undefined
                ? { linkedCoordId }
                : {}),
              ...(linkedDeliverId !== undefined
                ? { linkedDeliverId }
                : {}),
            },
          })
          return `followup updated id=${res.followup.followupId} status=${res.followup.status} rev=${res.revision}`
        })),
  )

  if (allowMate) {
    register(
      'anchor_coord_open',
      'Anchor Coordinate With Firstmate',
      'Request Firstmate coordination on a dependency or relay a cross-mate user quote (strictly Mate -> Firstmate).',
      Type.Object({
        coordId: Type.String(),
        summary: Type.String(),
        trackId: Type.Optional(Type.String()),
        relatedAskId: Type.Optional(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('coord-open')
            const coordId = yield* decodeCoordId(String(params.coordId))
            const summary = yield* decodeText(String(params.summary))
            const trackId = params.trackId !== undefined
              ? yield* decodeTrackId(String(params.trackId))
              : undefined
            const relatedAskId = params.relatedAskId !== undefined
              ? yield* decodeAskId(String(params.relatedAskId))
              : undefined
            const res = yield* client.rest.coordOpen({
              params: { workspaceId: ctx.workspaceId },
              payload: {
                opId,
                coordId,
                summary,
                ...(trackId !== undefined
                  ? { trackId }
                  : {}),
                ...(relatedAskId !== undefined
                  ? { relatedAskId }
                  : {}),
              },
            })
            return `coord opened id=${res.coord.coordId} wokeFirstmate=${res.wake !== undefined} rev=${res.revision}`
          })),
    )
  }

  if (allowFirstmate) {
    register(
      'anchor_coord_respond',
      'Anchor Respond To Coordination',
      'Firstmate responds to a Mate coordination request.',
      Type.Object({
        coordId: Type.String(),
        response: Type.String(),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('coord-resp')
            const coordId = yield* decodeCoordId(String(params.coordId))
            const response = yield* decodeText(String(params.response))
            const res = yield* client.rest.coordRespond({
              params: { workspaceId: ctx.workspaceId, coordId },
              payload: { opId, response },
            })
            return `coord responded id=${res.coord.coordId} wokeMate=${res.wake !== undefined} rev=${res.revision}`
          })),
    )
  }

  register(
    'anchor_decision_record',
    'Anchor Record Decision (Silent + Quote Echo)',
    'Silently record one or a batch of user Decisions with verbatim quotes and optional supersedes pointers.',
    Type.Object({
      decisionId: Type.Optional(Type.String()),
      quote: Type.Optional(Type.String()),
      heavy: Type.Optional(Type.Boolean()),
      trackId: Type.Optional(Type.String()),
      mateId: Type.Optional(Type.String()),
      note: Type.Optional(Type.String()),
      supersedes: Type.Optional(Type.String()),
      items: Type.Optional(Type.Array(DecisionDraftTypeBox)),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('decision-record')
          let drafts: Array<DecisionDraft>
          if (params.items !== undefined) {
            const parsed = yield* decodeDecisionDraftArray(params.items)
            if (parsed === undefined || parsed.length === 0) {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: 'items must be a non-empty array of decision drafts.',
              })
            }
            drafts = parsed
          }
          else {
            drafts = [yield* decodeDecisionDraftParam(params)]
          }
          const [first, ...rest] = drafts
          const res = yield* client.rest.decisionRecord({
            params: { workspaceId: ctx.workspaceId },
            payload: {
              opId,
              items: [first!, ...rest],
            },
          })
          const summary = Array.join(
            Array.map(
              res.decisions,
              d => `[Quote Echo · decision=${d.decisionId}] Recorded (${d.heavy ? 'heavy' : 'light'}): "${d.quote}"`,
            ),
            '\n',
          )
          return `${summary} (rev=${res.revision})`
        })),
  )

  if (allowMate) {
    register(
      'anchor_deliver_submit',
      'Anchor Submit Deliver',
      'Submit track deliverable to user or firstmate with evidence and assumptions.',
      Type.Object({
        deliverId: Type.String(),
        trackId: Type.String(),
        to: Type.Union([
          Type.Literal('user'),
          Type.Literal('firstmate'),
        ]),
        body: Type.String(),
        evidence: Type.Optional(Type.Array(Type.String())),
        assumptions: Type.Optional(Type.Array(Type.String())),
        reworkOf: Type.Optional(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('deliver-submit')
            const deliverId = yield* decodeDeliverId(String(params.deliverId))
            const trackId = yield* decodeTrackId(String(params.trackId))
            const to = yield* decodeDeliverRecipient(params.to)
            const body = yield* decodeText(String(params.body))
            const evidence = yield* Effect.forEach(Array.isArray(params.evidence)
              ? params.evidence
              : [], e => decodeText(String(e)))
            const assumptions = yield* Effect.forEach(Array.isArray(params.assumptions)
              ? params.assumptions
              : [], a => decodeText(String(a)))
            const reworkOf = params.reworkOf !== undefined
              ? yield* decodeDeliverId(String(params.reworkOf))
              : undefined
            const res = yield* client.rest.deliverSubmit({
              params: { workspaceId: ctx.workspaceId },
              payload: {
                opId,
                deliverId,
                trackId,
                to,
                body,
                evidence,
                assumptions,
                ...(reworkOf !== undefined
                  ? { reworkOf }
                  : {}),
              },
            })
            return `deliver submitted id=${res.deliver.deliverId} to=${res.deliver.to} rev=${res.revision}`
          })),
    )

    register(
      'anchor_deliver_evidence_provide',
      'Anchor Provide Deliver Evidence',
      'Respond to an evidence request on an open Deliver.',
      Type.Object({
        deliverId: Type.String(),
        note: Type.String(),
        evidence: Type.Array(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('deliver-ev-prov')
            const deliverId = yield* decodeDeliverId(String(params.deliverId))
            const note = yield* decodeText(String(params.note))
            const evidence = yield* Effect.forEach(Array.isArray(params.evidence)
              ? params.evidence
              : [], e => decodeText(String(e)))
            const res = yield* client.rest.deliverEvidence({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: {
                _tag: 'Provide',
                opId,
                note,
                evidence,
              },
            })
            return `deliver evidence provided id=${res.deliver.deliverId} rev=${res.revision}`
          })),
    )
  }

  if (allowFirstmate) {
    register(
      'anchor_deliver_evidence_request',
      'Anchor Request Deliver Evidence',
      'Request additional evidence on an open Deliver (user-bound delivers require user quote).',
      Type.Object({
        deliverId: Type.String(),
        request: Type.String(),
        quote: Type.Optional(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('deliver-ev-req')
            const deliverId = yield* decodeDeliverId(String(params.deliverId))
            const request = yield* decodeText(String(params.request))
            const quote = params.quote !== undefined
              ? yield* decodeText(String(params.quote))
              : undefined
            const res = yield* client.rest.deliverEvidence({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: {
                _tag: 'Request',
                opId,
                request,
                ...(quote !== undefined
                  ? { quote }
                  : {}),
              },
            })
            return `deliver evidence requested id=${res.deliver.deliverId} rev=${res.revision}`
          })),
    )

    register(
      'anchor_deliver_escalate',
      'Anchor Escalate Deliver To User',
      'Firstmate escalates a Firstmate-reviewed Deliver to user for final acceptance.',
      Type.Object({
        deliverId: Type.String(),
        note: Type.Optional(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('deliver-escalate')
            const deliverId = yield* decodeDeliverId(String(params.deliverId))
            const note = params.note !== undefined
              ? yield* decodeText(String(params.note))
              : undefined
            const res = yield* client.rest.deliverEscalate({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: {
                opId,
                ...(note !== undefined
                  ? { note }
                  : {}),
              },
            })
            return `deliver escalated id=${res.deliver.deliverId} rev=${res.revision}`
          })),
    )
  }

  register(
    'anchor_deliver_settle',
    'Anchor Settle Deliver (with Quote Echo)',
    'Record user acceptance or rejection on an open Deliver (Accept strictly requires user judgment + verbatim quote).',
    Type.Object({
      deliverId: Type.String(),
      action: Type.Union([
        Type.Literal('Accept'),
        Type.Literal('Reject'),
      ]),
      judgedBy: Type.Union([
        Type.Literal('user'),
        Type.Literal('firstmate'),
      ]),
      quote: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
      decisions: Type.Optional(Type.Array(DecisionDraftTypeBox)),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('deliver-settle')
          const deliverId = yield* decodeDeliverId(String(params.deliverId))
          const judgedBy = yield* decodeDeliverRecipient(params.judgedBy)
          const quote = params.quote !== undefined
            ? yield* decodeText(String(params.quote))
            : undefined
          const decisions = yield* decodeDecisionDraftArray(params.decisions)
          if (params.action === 'Accept') {
            if (judgedBy !== 'user')
              return yield* Fault.make({ code: 'FORBIDDEN', message: 'Deliver Accept strictly requires judgedBy="user".' })
            const res = yield* client.rest.deliverSettle({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: {
                opId,
                verdict: {
                  _tag: 'Accept',
                  judgedBy: 'user',
                  ...(quote !== undefined
                    ? { quote }
                    : {}),
                },
                ...(decisions !== undefined && decisions.length > 0
                  ? { decisions }
                  : {}),
              },
            })
            return `[Quote Echo · deliver=${res.deliver.deliverId}] Accepted by user${quote !== undefined
              ? `: "${quote}"`
              : ''} (decisions=${res.decisions.length}, rev=${res.revision})`
          }
          if (params.action !== 'Reject') {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'deliver settle action must be "Accept" or "Reject".',
            })
          }
          const reason = yield* decodeText(String(params.reason ?? ''))
          const res = yield* client.rest.deliverSettle({
            params: { workspaceId: ctx.workspaceId, deliverId },
            payload: {
              opId,
              verdict: {
                _tag: 'Reject',
                judgedBy,
                reason,
                ...(quote !== undefined
                  ? { quote }
                  : {}),
              },
              ...(decisions !== undefined && decisions.length > 0
                ? { decisions }
                : {}),
            },
          })
          return `[Quote Echo · deliver=${res.deliver.deliverId}] Rejected (${judgedBy}): ${reason} (rev=${res.revision})`
        })),
  )

  register(
    'anchor_deliver_cancel',
    'Anchor Cancel Deliver',
    'Withdraw an open Deliver or record user waiver of a rejected rework obligation.',
    Type.Object({
      deliverId: Type.String(),
      mode: Type.Union([
        Type.Literal('Withdraw'),
        Type.Literal('WaiveRework'),
      ]),
      reason: Type.String(),
      quote: Type.Optional(Type.String()),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('deliver-cancel')
          const deliverId = yield* decodeDeliverId(String(params.deliverId))
          const reason = yield* decodeText(String(params.reason))
          if (params.mode === 'Withdraw') {
            const res = yield* client.rest.deliverCancel({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: { _tag: 'Withdraw', opId, reason },
            })
            return `deliver withdrawn id=${res.deliver.deliverId} rev=${res.revision}`
          }
          if (params.mode !== 'WaiveRework') {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'deliver cancel mode must be "Withdraw" or "WaiveRework".',
            })
          }
          const quote = params.quote !== undefined
            ? yield* decodeText(String(params.quote))
            : undefined
          const res = yield* client.rest.deliverCancel({
            params: { workspaceId: ctx.workspaceId, deliverId },
            payload: {
              _tag: 'WaiveRework',
              opId,
              judgedBy: 'user',
              disposition: reason,
              ...(quote !== undefined
                ? { quote }
                : {}),
            },
          })
          return `deliver rework waived id=${res.deliver.deliverId} rev=${res.revision}`
        })),
  )

  if (allowFirstmate) {
    register(
      'anchor_deliver_reopen',
      'Anchor Reopen Deliver',
      'Reopen an Accepted or un-superseded Rejected Deliver with user confirmation.',
      Type.Object({
        deliverId: Type.String(),
        reason: Type.String(),
        quote: Type.Optional(Type.String()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('deliver-reopen')
            const deliverId = yield* decodeDeliverId(String(params.deliverId))
            const reason = yield* decodeText(String(params.reason))
            const quote = params.quote !== undefined
              ? yield* decodeText(String(params.quote))
              : undefined
            const res = yield* client.rest.deliverReopen({
              params: { workspaceId: ctx.workspaceId, deliverId },
              payload: {
                opId,
                reason,
                ...(quote !== undefined
                  ? { quote }
                  : {}),
              },
            })
            return `deliver reopened id=${res.deliver.deliverId} rev=${res.revision}`
          })),
    )
  }

  register(
    'anchor_track_retire',
    'Anchor Track Retire',
    'Versioned retire of an active Track after Kit decision export and Git archival.',
    Type.Object({
      trackId: Type.String(),
      expectedRevision: Type.Number(),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('track-retire')
          const trackId = yield* decodeTrackId(String(params.trackId))
          const expectedRevision = yield* decodeNat(Number(params.expectedRevision))
          const res = yield* client.rest.trackRetire({
            params: { workspaceId: ctx.workspaceId, trackId },
            payload: { opId, expectedRevision },
          })
          return `retired track=${res.track.trackId} clearedWakes=${res.clearedWakes} rev=${res.revision}`
        })),
  )

  if (allowFirstmate) {
    register(
      'anchor_wake',
      'Anchor Vertical Wake (Firstmate -> Mate)',
      'Firstmate sends explicit vertical wake to an assigned Mate, separating userQuote and Context-Only agentStatement.',
      Type.Object({
        mateId: Type.String(),
        agentStatement: Type.Optional(Type.String()),
        userQuote: Type.Optional(Type.String()),
        quoteOrigin: Type.Optional(Type.String()),
        urgent: Type.Optional(Type.Boolean()),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            if (ctx.role._tag !== 'Firstmate') {
              return yield* Fault.make({
                code: 'FORBIDDEN',
                message: 'anchor_wake is strictly restricted to Firstmate; Mates must use anchor_coord_open or anchor_ask_open.',
              })
            }
            const opId = yield* makeToolOpId('wake-send')
            const mateId = yield* decodeMateId(String(params.mateId))
            const agentStatement = params.agentStatement !== undefined
              ? yield* decodeText(String(params.agentStatement))
              : undefined
            const userQuote = params.userQuote !== undefined
              ? yield* decodeText(String(params.userQuote))
              : undefined
            const quoteOrigin = params.quoteOrigin !== undefined
              ? yield* decodeText(String(params.quoteOrigin))
              : undefined
            const res = yield* client.rest.wakeSend({
              params: { workspaceId: ctx.workspaceId },
              payload: {
                opId,
                target: { _tag: 'Mate', mateId },
                urgent: Boolean(params.urgent),
                ...(agentStatement !== undefined
                  ? { agentStatement }
                  : {}),
                ...(userQuote !== undefined
                  ? { userQuote }
                  : {}),
                ...(quoteOrigin !== undefined
                  ? { quoteOrigin }
                  : {}),
              },
            })
            return `vertical wake sent wake=${res.wake.wakeId} to=${mateId} rev=${res.revision}`
          })),
    )

    register(
      'anchor_notice_ack',
      'Anchor Acknowledge Notice',
      'Firstmate acknowledges a Notice in Inbox.',
      Type.Object({
        noticeId: Type.String(),
      }),
      params =>
        withClient((client, ctx) =>
          Effect.gen(function* () {
            const opId = yield* makeToolOpId('notice-ack')
            const noticeId = yield* decodeId(String(params.noticeId))
            const res = yield* client.rest.noticeAck({
              params: { workspaceId: ctx.workspaceId, noticeId },
              payload: { opId },
            })
            return `notice acked id=${res.noticeId} acked=${res.acked} rev=${res.revision}`
          })),
    )

    register(
      'anchor_bg_run',
      'Anchor Firstmate Auto-Background Command',
      'Run a local shell command; detaches automatically after 5 seconds and reports via followUp or Notice.',
      Type.Object({
        command: Type.String(),
        args: Type.Optional(Type.Array(Type.String())),
      }),
      params =>
        Effect.gen(function* () {
          const ctxOpt = getContext()
          if (Option.isNone(ctxOpt)) {
            return yield* Fault.make({
              code: 'UNAVAILABLE',
              message: 'Anchor Pi session is not bound to a workspace.',
            })
          }
          const ctx = ctxOpt.value
          if (ctx.role._tag !== 'Firstmate') {
            return yield* Fault.make({
              code: 'FORBIDDEN',
              message: 'anchor_bg_run is reserved for Firstmate sessions.',
            })
          }
          const args = Array.isArray(params.args)
            ? Array.map(params.args, a => String(a))
            : []
          const started = yield* runWithAutoBackground({
            command: String(params.command),
            args,
            cwd: ctx.cwd,
            socketPath: ctx.socketPath,
            workspaceId: ctx.workspaceId,
            isSessionActive: options.isSessionActive ?? (() => Option.isSome(getContext())),
            host: {
              sendMessage: (message, opts) => pi.sendMessage(message, opts),
            },
          })
          if (started._tag === 'Completed')
            return `exit=${started.outcome.exitCode}\n${started.outcome.stdout}${started.outcome.stderr}`
          return `backgrounded job=${started.jobId} (exceeded 5s threshold; will followUp or emit Notice on exit)`
        }),
    )
  }

  return registered
}
