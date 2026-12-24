import type { PiToolRegistry } from './common'
import type { DecisionDraft } from '@/wire'
import { Array, Effect, Option } from 'effect'
import { Type } from 'typebox'
import { Fault } from '@/wire'
import { runWithAutoBackground } from '../bg-command'
import {
  DecisionDraftTypeBox,
  decodeContinuity,
  decodeDecisionDraftArray,
  decodeDecisionDraftParam,
  decodeDeliverId,
  decodeDeliverRecipient,
  decodeNat,
  decodeText,
  decodeTrackId,
  makeToolOpId,
} from './common'

export function registerGovernancePiTools(reg: PiToolRegistry): void {
  const { register, withClient, allowMate, allowFirstmate, options } = reg
  const { pi, getContext } = options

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
}
