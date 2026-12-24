import type { AskOption } from '@/wire'
import { Console, Effect, Option, Schema, String } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import {
  AskId,
  CoordId,
  Fault,
  FollowupId,
  GenerationFromString,
  Id,
  MateId,
  Text,
  TrackId,
} from '@/wire'
import {
  boardFlag,
  genFlag,
  leaseGenFlag,
  opIdFlag,
  runWriteCommand,
  workspaceFlag,
  workspaceRootFlag,
} from './common'

const leaseAcquireCmd = Command.make(
  'acquire',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    holderId: Flag.String('holder').pipe(Flag.withSchema(Text)),
    takeover: Flag.Boolean('takeover').pipe(Flag.withDefault(false)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, holderId, takeover, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'lease.acquire',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.leaseAcquire({
            params: { workspaceId: workspace },
            payload: { opId: resolvedOpId, holderId, takeover },
          })
          yield* Console.log(
            `lease acquired=${res.acquired} gen=${res.lease.leaseGen} holder=${res.lease.holderId} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const leaseReleaseCmd = Command.make(
  'release',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'lease.release',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.leaseRelease({
            params: { workspaceId: workspace },
            payload: { opId: resolvedOpId },
          })
          yield* Console.log(`lease released=${res.released} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

export const leaseCmd = Command.make('lease').pipe(
  Command.withSubcommands([leaseAcquireCmd, leaseReleaseCmd]),
)

const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

const parseAskOptionFlag = Effect.fn('hosts/cli/collab/parseAskOptionFlag')(function* (raw: string) {
  const firstColonOpt = String.indexOf(':')(raw)
  const firstColon = Option.getOrElse(firstColonOpt, () => -1)
  const restAfterFirst = firstColon >= 0
    ? String.slice(firstColon + 1)(raw)
    : ''
  const secondRelOpt = String.indexOf(':')(restAfterFirst)
  const secondColon = Option.isSome(secondRelOpt)
    ? firstColon + 1 + secondRelOpt.value
    : -1
  if (firstColon <= 0 || secondColon <= firstColon + 1 || secondColon >= raw.length - 1) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Invalid --option "${raw}". Expected format "id:label:tradeoff".`,
    })
  }
  const id = yield* decodeId(String.slice(0, firstColon)(raw)).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
  )
  const label = yield* decodeText(String.slice(firstColon + 1, secondColon)(raw)).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
  )
  const tradeoff = yield* decodeText(String.slice(secondColon + 1)(raw)).pipe(
    Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
  )
  const opt: AskOption = { id, label, tradeoff }
  return opt
})

const askOpenCmd = Command.make(
  'open',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    askId: Argument.String('askId').pipe(Argument.withSchema(AskId)),
    question: Flag.String('question').pipe(Flag.withAlias('q'), Flag.withSchema(Text)),
    options: Flag.String('option').pipe(Flag.between(0, 16)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, askId, question, options, track, mate, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'ask.open',
        workspaceId: workspace,
        workspaceRoot,
        board: false,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const trackVal = Option.getOrUndefined(track)
          const parsedOptions = options.length > 0
            ? yield* Effect.forEach(options, parseAskOptionFlag)
            : undefined
          const res = yield* client.rest.askOpen({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              askId,
              question,
              ...(trackVal !== undefined
                ? { trackId: trackVal }
                : {}),
              ...(parsedOptions !== undefined
                ? { options: parsedOptions }
                : {}),
            },
          })
          yield* Console.log(`ask.open id=${res.ask.askId} v=${res.ask.version} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const askReplyCmd = Command.make(
  'reply',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    askId: Argument.String('askId').pipe(Argument.withSchema(AskId)),
    expectedVersion: Flag.String('version').pipe(Flag.withSchema(GenerationFromString)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text)),
    origin: Flag.String('origin').pipe(Flag.withSchema(Text), Flag.optional),
    optionId: Flag.String('option').pipe(Flag.withSchema(Id), Flag.optional),
    followupId: Flag.String('followup-id').pipe(Flag.withSchema(FollowupId), Flag.optional),
    followupSummary: Flag.String('followup-summary').pipe(Flag.withSchema(Text), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({
    workspace,
    workspaceRoot,
    askId,
    expectedVersion,
    quote,
    origin,
    optionId,
    followupId,
    followupSummary,
    mate,
    board,
    gen,
    leaseGen,
    opId,
  }) =>
    runWriteCommand(
      {
        verb: 'ask.reply',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const originVal = Option.getOrUndefined(origin)
          const optVal = Option.getOrUndefined(optionId)
          const fId = Option.getOrUndefined(followupId)
          const fSum = Option.getOrUndefined(followupSummary)
          if ((fId !== undefined) !== (fSum !== undefined)) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: '--followup-id and --followup-summary must be provided together.',
            })
          }
          const followups = fId !== undefined && fSum !== undefined
            ? [
                { followupId: fId, summary: fSum },
              ]
            : undefined
          const res = yield* client.rest.askReply({
            params: { workspaceId: workspace, askId },
            payload: {
              opId: resolvedOpId,
              expectedVersion,
              quote,
              ...(originVal !== undefined
                ? { origin: originVal }
                : {}),
              ...(optVal !== undefined
                ? { selectedOptionId: optVal }
                : {}),
              ...(followups !== undefined
                ? { followups }
                : {}),
            },
          })
          yield* Console.log(
            `ask.reply id=${res.ask.askId} followups=${res.followups.length} woke=${res.wake !== undefined} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const askCancelCmd = Command.make(
  'cancel',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    askId: Argument.String('askId').pipe(Argument.withSchema(AskId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    supersededBy: Flag.String('superseded-by').pipe(Flag.withSchema(AskId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, askId, reason, supersededBy, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'ask.cancel',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const supVal = Option.getOrUndefined(supersededBy)
          const res = yield* client.rest.askCancel({
            params: { workspaceId: workspace, askId },
            payload: {
              opId: resolvedOpId,
              reason,
              ...(supVal !== undefined
                ? { supersededBy: supVal }
                : {}),
            },
          })
          yield* Console.log(`ask.cancel id=${res.ask.askId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const askReopenCmd = Command.make(
  'reopen',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    askId: Argument.String('askId').pipe(Argument.withSchema(AskId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, askId, reason, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'ask.reopen',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.askReopen({
            params: { workspaceId: workspace, askId },
            payload: { opId: resolvedOpId, reason },
          })
          yield* Console.log(`ask.reopen id=${res.ask.askId} v=${res.ask.version} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

export const askCmd = Command.make('ask').pipe(
  Command.withSubcommands([
    askOpenCmd,
    askReplyCmd,
    askCancelCmd,
    askReopenCmd,
  ]),
)

const followupUpdateCmd = Command.make(
  'update',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    followupId: Argument.String('followupId').pipe(Argument.withSchema(FollowupId)),
    status: Flag.Literals('status', ['in_progress', 'resolved']),
    disposition: Flag.String('disposition').pipe(Flag.withSchema(Text), Flag.optional),
    linkedCoord: Flag.String('linked-coord').pipe(Flag.withSchema(CoordId), Flag.optional),
    linkedDeliver: Flag.String('linked-deliver').pipe(Flag.withSchema(Id), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, followupId, status, disposition, linkedCoord, linkedDeliver, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'followup.update',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const dispVal = Option.getOrUndefined(disposition)
          const coordVal = Option.getOrUndefined(linkedCoord)
          const deliverVal = Option.getOrUndefined(linkedDeliver)
          const res = yield* client.rest.followupUpdate({
            params: { workspaceId: workspace, followupId },
            payload: {
              opId: resolvedOpId,
              status,
              ...(dispVal !== undefined
                ? { disposition: dispVal }
                : {}),
              ...(coordVal !== undefined
                ? { linkedCoordId: coordVal }
                : {}),
              ...(deliverVal !== undefined
                ? { linkedDeliverId: deliverVal }
                : {}),
            },
          })
          yield* Console.log(
            `followup.update id=${res.followup.followupId} status=${res.followup.status} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

export const followupCmd = Command.make('followup').pipe(
  Command.withSubcommands([followupUpdateCmd]),
)

const coordOpenCmd = Command.make(
  'open',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    coordId: Argument.String('coordId').pipe(Argument.withSchema(CoordId)),
    summary: Flag.String('summary').pipe(Flag.withSchema(Text)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackId), Flag.optional),
    relatedAsk: Flag.String('related-ask').pipe(Flag.withSchema(AskId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId)),
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, coordId, summary, track, relatedAsk, mate, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'coord.open',
        workspaceId: workspace,
        workspaceRoot,
        board: false,
        mateId: mate,
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const trackVal = Option.getOrUndefined(track)
          const askVal = Option.getOrUndefined(relatedAsk)
          const res = yield* client.rest.coordOpen({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              coordId,
              summary,
              ...(trackVal !== undefined
                ? { trackId: trackVal }
                : {}),
              ...(askVal !== undefined
                ? { relatedAskId: askVal }
                : {}),
            },
          })
          yield* Console.log(
            `coord.open id=${res.coord.coordId} woke=${res.wake !== undefined} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const coordRespondCmd = Command.make(
  'respond',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    coordId: Argument.String('coordId').pipe(Argument.withSchema(CoordId)),
    response: Flag.String('response').pipe(Flag.withSchema(Text)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, coordId, response, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'coord.respond',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.coordRespond({
            params: { workspaceId: workspace, coordId },
            payload: { opId: resolvedOpId, response },
          })
          yield* Console.log(
            `coord.respond id=${res.coord.coordId} woke=${res.wake !== undefined} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const coordCancelCmd = Command.make(
  'cancel',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    coordId: Argument.String('coordId').pipe(Argument.withSchema(CoordId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, coordId, reason, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'coord.cancel',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.coordCancel({
            params: { workspaceId: workspace, coordId },
            payload: { opId: resolvedOpId, reason },
          })
          yield* Console.log(`coord.cancel id=${res.coord.coordId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

export const coordCmd = Command.make('coord').pipe(
  Command.withSubcommands([coordOpenCmd, coordRespondCmd, coordCancelCmd]),
)

export const wakeSendCmd = Command.make(
  'send',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    toFirstmate: Flag.Boolean('to-firstmate').pipe(Flag.withDefault(false)),
    toMate: Flag.String('to-mate').pipe(Flag.withSchema(MateId), Flag.optional),
    statement: Flag.String('statement').pipe(Flag.withSchema(Text), Flag.optional),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    origin: Flag.String('origin').pipe(Flag.withSchema(Text), Flag.optional),
    urgent: Flag.Boolean('urgent').pipe(Flag.withDefault(false)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, toFirstmate, toMate, statement, quote, origin, urgent, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'wake.send',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const toMateVal = Option.getOrUndefined(toMate)
          if (toFirstmate === (toMateVal !== undefined)) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'Specify exactly one target: --to-firstmate or --to-mate <mateId>.',
            })
          }
          const target = toFirstmate
            ? { _tag: 'Firstmate' as const }
            : { _tag: 'Mate' as const, mateId: toMateVal! }
          const stmtVal = Option.getOrUndefined(statement)
          const quoteVal = Option.getOrUndefined(quote)
          const originVal = Option.getOrUndefined(origin)
          const res = yield* client.rest.wakeSend({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              target,
              urgent,
              ...(stmtVal !== undefined
                ? { agentStatement: stmtVal }
                : {}),
              ...(quoteVal !== undefined
                ? { userQuote: quoteVal }
                : {}),
              ...(originVal !== undefined
                ? { quoteOrigin: originVal }
                : {}),
            },
          })
          yield* Console.log(`wake.send wake=${res.wake.wakeId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

export const noticeAckCmd = Command.make(
  'ack',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    noticeId: Argument.String('noticeId').pipe(Argument.withSchema(Id)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, noticeId, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'notice.ack',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.noticeAck({
            params: { workspaceId: workspace, noticeId },
            payload: { opId: resolvedOpId },
          })
          yield* Console.log(`notice.ack id=${res.noticeId} acked=${res.acked} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)
