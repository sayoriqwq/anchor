import type { PiToolRegistry } from './common'
import { Effect } from 'effect'
import { Type } from 'typebox'
import { Fault } from '@/wire'
import {
  DecisionDraftTypeBox,
  decodeAskId,
  decodeCoordId,
  decodeDecisionDraftArray,
  decodeFollowupId,
  decodeGen,
  decodeId,
  decodeMateId,
  decodeText,
  decodeTrackId,
  makeToolOpId,
} from './common'

export function registerCollabPiTools(reg: PiToolRegistry): void {
  const { register, withClient, allowMate, allowFirstmate } = reg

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
  }
}
