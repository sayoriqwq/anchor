import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { HttpClientError } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import type { Caller, Generation, MateId, WorkspaceId } from '@/wire'
import { Array, Clock, Effect, Option, Random, Schema } from 'effect'
import { Type } from 'typebox'
import {
  AskId,
  ContinuitySummary,
  CoordId,
  DecisionId,
  DeliverId,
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

export interface RegisterPiToolsOptions {
  readonly pi: ExtensionAPI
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

function callerForRole(role: PiToolRole): Caller {
  return role._tag === 'Firstmate'
    ? { _tag: 'Firstmate', leaseGen: role.leaseGen }
    : { _tag: 'Mate', mateId: role.mateId, generation: role.generation }
}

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

  const withClient = <A, E>(
    run: (
      client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>,
      ctx: { readonly workspaceId: WorkspaceId, readonly role: PiToolRole },
    ) => Effect.Effect<A, E>,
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
        const client = yield* makeScopedAnchorUdsClient({
          socketPath: ctx.socketPath,
          caller: callerForRole(ctx.role),
        })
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
        })),
  )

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
    'Record user reply to an Ask with verbatim user quote and optional followup.',
    Type.Object({
      askId: Type.String(),
      expectedVersion: Type.Number(),
      quote: Type.String(),
      followupId: Type.Optional(Type.String()),
      followupSummary: Type.Optional(Type.String()),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('ask-reply')
          const askId = yield* decodeAskId(String(params.askId))
          const expectedVersion = yield* decodeGen(Number(params.expectedVersion))
          const quote = yield* decodeText(String(params.quote))
          const followups = params.followupId !== undefined && params.followupSummary !== undefined
            ? [
                {
                  followupId: yield* decodeFollowupId(String(params.followupId)),
                  summary: yield* decodeText(String(params.followupSummary)),
                },
              ]
            : undefined
          const res = yield* client.rest.askReply({
            params: { workspaceId: ctx.workspaceId, askId },
            payload: {
              opId,
              expectedVersion,
              quote,
              ...(followups !== undefined
                ? { followups }
                : {}),
            },
          })
          return `[Quote Echo · ask=${res.ask.askId}] User said: "${quote}" (followups=${res.followups.length}, rev=${res.revision})`
        })),
  )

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

  register(
    'anchor_decision_record',
    'Anchor Record Decision (Silent + Quote Echo)',
    'Silently record a user Decision with verbatim quote and optional supersedes pointer.',
    Type.Object({
      decisionId: Type.String(),
      quote: Type.String(),
      heavy: Type.Boolean(),
      trackId: Type.Optional(Type.String()),
      mateId: Type.Optional(Type.String()),
      note: Type.Optional(Type.String()),
      supersedes: Type.Optional(Type.String()),
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('decision-record')
          const decisionId = yield* decodeDecisionId(String(params.decisionId))
          const quote = yield* decodeText(String(params.quote))
          const heavy = Boolean(params.heavy)
          const trackId = params.trackId !== undefined
            ? yield* decodeTrackId(String(params.trackId))
            : undefined
          const mateId = params.mateId !== undefined
            ? yield* decodeMateId(String(params.mateId))
            : undefined
          const note = params.note !== undefined
            ? yield* decodeText(String(params.note))
            : undefined
          const supersedes = params.supersedes !== undefined
            ? yield* decodeDecisionId(String(params.supersedes))
            : undefined
          const res = yield* client.rest.decisionRecord({
            params: { workspaceId: ctx.workspaceId },
            payload: {
              opId,
              items: [
                {
                  decisionId,
                  quote,
                  heavy,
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
                },
              ],
            },
          })
          return `[Quote Echo · decision=${decisionId}] Recorded (${heavy ? 'heavy' : 'light'}): "${quote}" (rev=${res.revision})`
        })),
  )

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
          const to = params.to === 'firstmate'
            ? ('firstmate' as const)
            : ('user' as const)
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
    }),
    params =>
      withClient((client, ctx) =>
        Effect.gen(function* () {
          const opId = yield* makeToolOpId('deliver-settle')
          const deliverId = yield* decodeDeliverId(String(params.deliverId))
          const quote = params.quote !== undefined
            ? yield* decodeText(String(params.quote))
            : undefined
          if (params.action === 'Accept') {
            if (params.judgedBy !== 'user')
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
              },
            })
            return `[Quote Echo · deliver=${res.deliver.deliverId}] Accepted by user${quote !== undefined
              ? `: "${quote}"`
              : ''} (rev=${res.revision})`
          }
          const reason = yield* decodeText(String(params.reason ?? ''))
          const judgedBy = params.judgedBy === 'firstmate'
            ? ('firstmate' as const)
            : ('user' as const)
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
            },
          })
          return `[Quote Echo · deliver=${res.deliver.deliverId}] Rejected (${judgedBy}): ${reason} (rev=${res.revision})`
        })),
  )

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

  return registered
}
