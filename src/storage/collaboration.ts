import type { StorageBase } from './internal'
import type {
  Ask,
  AskId,
  CoordId,
  Coordination,
  Followup,
  FollowupId,
  MateId,
  Station,
  TrackId,
} from '@/wire'
import { Effect, Option, Schema } from 'effect'
import {
  AskCancel,
  AskId as AskIdSchema,
  AskOption,
  AskReply,
  CoordId as CoordIdSchema,
  Fault,
  FollowupId as FollowupIdSchema,
  FollowupStatus,
  Generation,
  Id,
  MateId as MateIdSchema,
  Nat,
  Text,
  TrackId as TrackIdSchema,
} from '@/wire'
import { decodeOneOptionStrict, decodeRowsStrict, mapStorageError } from './internal'

const AskOptionsJson = Schema.Array(AskOption).pipe(Schema.fromJsonString)
const AskReplyJson = Schema.fromJsonString(AskReply)
const AskCancelJson = Schema.fromJsonString(AskCancel)

const AskRow = Schema.Struct({
  ask_id: AskIdSchema,
  version: Generation,
  asker_station_tag: Schema.Literals(['Firstmate', 'Mate']),
  asker_mate_id: Schema.NullOr(MateIdSchema),
  track_id: Schema.NullOr(TrackIdSchema),
  question: Text,
  options_json: AskOptionsJson,
  status: Schema.Literals(['Open', 'Answered', 'Cancelled']),
  reply_json: Schema.NullOr(AskReplyJson),
  cancel_json: Schema.NullOr(AskCancelJson),
  created_at: Nat,
  updated_at: Nat,
})

const FollowupRow = Schema.Struct({
  followup_id: FollowupIdSchema,
  ask_id: AskIdSchema,
  owner_station_tag: Schema.Literals(['Firstmate', 'Mate']),
  owner_mate_id: Schema.NullOr(MateIdSchema),
  track_id: Schema.NullOr(TrackIdSchema),
  summary: Text,
  reply_quote: Text,
  status: FollowupStatus,
  disposition: Schema.NullOr(Text),
  linked_coord_id: Schema.NullOr(CoordIdSchema),
  linked_deliver_id: Schema.NullOr(Id),
  created_at: Nat,
  updated_at: Nat,
})

const CoordRow = Schema.Struct({
  coord_id: CoordIdSchema,
  requester_mate_id: MateIdSchema,
  track_id: Schema.NullOr(TrackIdSchema),
  summary: Text,
  related_ask_id: Schema.NullOr(AskIdSchema),
  status: Schema.Literals(['Open', 'Responded', 'Cancelled']),
  response: Schema.NullOr(Text),
  cancel_reason: Schema.NullOr(Text),
  created_at: Nat,
  updated_at: Nat,
})

function decodeStation(tag: 'Firstmate' | 'Mate', mateId: MateId | null, context: string): Effect.Effect<Station, Fault> {
  if (tag === 'Firstmate') {
    if (mateId !== null)
      return Effect.fail(Fault.make({ code: 'INTERNAL', message: `Corrupt ${context}: Firstmate has non-null mate_id` }))
    return Effect.succeed({ _tag: 'Firstmate' as const })
  }
  if (mateId === null)
    return Effect.fail(Fault.make({ code: 'INTERNAL', message: `Corrupt ${context}: Mate has null mate_id` }))
  return Effect.succeed({ _tag: 'Mate' as const, mateId })
}

function rowToAsk(row: typeof AskRow.Type): Effect.Effect<Ask, Fault> {
  return Effect.gen(function* () {
    const asker = yield* decodeStation(row.asker_station_tag, row.asker_mate_id, `ask ${row.ask_id}`)
    let state: Ask['state']
    if (row.status === 'Open') {
      state = { _tag: 'Open' }
    }
    else if (row.status === 'Answered') {
      if (row.reply_json === null)
        return yield* Fault.make({ code: 'INTERNAL', message: `Corrupt ask ${row.ask_id}: Answered without reply_json` })
      state = { _tag: 'Answered', reply: row.reply_json }
    }
    else {
      if (row.cancel_json === null)
        return yield* Fault.make({ code: 'INTERNAL', message: `Corrupt ask ${row.ask_id}: Cancelled without cancel_json` })
      state = { _tag: 'Cancelled', cancel: row.cancel_json }
    }
    return {
      askId: row.ask_id,
      version: row.version,
      asker,
      question: row.question,
      options: row.options_json,
      state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.track_id !== null
        ? { trackId: row.track_id }
        : {}),
    }
  })
}

function rowToFollowup(row: typeof FollowupRow.Type): Effect.Effect<Followup, Fault> {
  return Effect.gen(function* () {
    const owner = yield* decodeStation(row.owner_station_tag, row.owner_mate_id, `followup ${row.followup_id}`)
    return {
      followupId: row.followup_id,
      askId: row.ask_id,
      owner,
      summary: row.summary,
      replyQuote: row.reply_quote,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.track_id !== null
        ? { trackId: row.track_id }
        : {}),
      ...(row.disposition !== null
        ? { disposition: row.disposition }
        : {}),
      ...(row.linked_coord_id !== null
        ? { linkedCoordId: row.linked_coord_id }
        : {}),
      ...(row.linked_deliver_id !== null
        ? { linkedDeliverId: row.linked_deliver_id }
        : {}),
    }
  })
}

function rowToCoord(row: typeof CoordRow.Type): Effect.Effect<Coordination, Fault> {
  if (row.status === 'Open') {
    return Effect.succeed({
      coordId: row.coord_id,
      requesterMateId: row.requester_mate_id,
      summary: row.summary,
      state: { _tag: 'Open' },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.track_id !== null
        ? { trackId: row.track_id }
        : {}),
      ...(row.related_ask_id !== null
        ? { relatedAskId: row.related_ask_id }
        : {}),
    })
  }
  if (row.status === 'Responded') {
    if (row.response === null)
      return Effect.fail(Fault.make({ code: 'INTERNAL', message: `Corrupt coord ${row.coord_id}: Responded without response` }))
    return Effect.succeed({
      coordId: row.coord_id,
      requesterMateId: row.requester_mate_id,
      summary: row.summary,
      state: { _tag: 'Responded', response: row.response, respondedAt: row.updated_at },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.track_id !== null
        ? { trackId: row.track_id }
        : {}),
      ...(row.related_ask_id !== null
        ? { relatedAskId: row.related_ask_id }
        : {}),
    })
  }
  if (row.cancel_reason === null)
    return Effect.fail(Fault.make({ code: 'INTERNAL', message: `Corrupt coord ${row.coord_id}: Cancelled without reason` }))
  return Effect.succeed({
    coordId: row.coord_id,
    requesterMateId: row.requester_mate_id,
    summary: row.summary,
    state: { _tag: 'Cancelled', reason: row.cancel_reason, cancelledAt: row.updated_at },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.track_id !== null
      ? { trackId: row.track_id }
      : {}),
    ...(row.related_ask_id !== null
      ? { relatedAskId: row.related_ask_id }
      : {}),
  })
}

export function makeCollaborationAccess(base: StorageBase) {
  const { sql } = base
  const encodeOptions = Schema.encodeEffect(AskOptionsJson)
  const encodeReply = Schema.encodeEffect(AskReplyJson)
  const encodeCancel = Schema.encodeEffect(AskCancelJson)
  const decodeAskOpt = decodeOneOptionStrict(AskRow, 'Failed to decode ask row')
  const decodeAsks = decodeRowsStrict(AskRow, 'Failed to decode ask rows')
  const decodeFollowupOpt = decodeOneOptionStrict(FollowupRow, 'Failed to decode followup row')
  const decodeFollowups = decodeRowsStrict(FollowupRow, 'Failed to decode followup rows')
  const decodeCoordOpt = decodeOneOptionStrict(CoordRow, 'Failed to decode coordination row')
  const decodeCoords = decodeRowsStrict(CoordRow, 'Failed to decode coordination rows')

  const getAsk = Effect.fn('storage/collaboration/getAsk')(function* (askId: AskId) {
    const rows = yield* sql`SELECT * FROM asks WHERE ask_id = ${askId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query ask')),
    )
    const row = yield* decodeAskOpt(rows)
    if (Option.isNone(row))
      return Option.none<Ask>()
    const ask = yield* rowToAsk(row.value)
    return Option.some(ask)
  })

  const listAsks = Effect.fn('storage/collaboration/listAsks')(function* () {
    const rows = yield* sql`SELECT * FROM asks ORDER BY created_at ASC, ask_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list asks')),
    )
    const decoded = yield* decodeAsks(rows)
    return yield* Effect.forEach(decoded, rowToAsk)
  })

  const listOpenAsksForMate = Effect.fn('storage/collaboration/listOpenAsksForMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM asks
      WHERE asker_station_tag = 'Mate' AND asker_mate_id = ${mateId} AND status = 'Open'
      ORDER BY created_at ASC, ask_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list open asks for mate')))
    const decoded = yield* decodeAsks(rows)
    return yield* Effect.forEach(decoded, rowToAsk)
  })

  const listOpenAsksByTrack = Effect.fn('storage/collaboration/listOpenAsksByTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM asks
      WHERE track_id = ${trackId} AND status = 'Open'
      ORDER BY created_at ASC, ask_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list open asks for track')))
    const decoded = yield* decodeAsks(rows)
    return yield* Effect.forEach(decoded, rowToAsk)
  })

  const insertAsk = Effect.fn('storage/collaboration/insertAsk')(function* (ask: Ask) {
    const optionsJson = yield* encodeOptions(ask.options).pipe(
      Effect.mapError(mapStorageError('Failed to encode ask options')),
    )
    const askerMateId = ask.asker._tag === 'Mate'
      ? ask.asker.mateId
      : null
    yield* sql`
      INSERT INTO asks (
        ask_id, version, asker_station_tag, asker_mate_id, track_id,
        question, options_json, status, reply_json, cancel_json, created_at, updated_at
      ) VALUES (
        ${ask.askId},
        ${ask.version},
        ${ask.asker._tag},
        ${askerMateId},
        ${ask.trackId ?? null},
        ${ask.question},
        ${optionsJson},
        'Open',
        NULL,
        NULL,
        ${ask.createdAt},
        ${ask.updatedAt}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert ask')))
  })

  const updateAsk = Effect.fn('storage/collaboration/updateAsk')(function* (ask: Ask) {
    const replyJson = ask.state._tag === 'Answered'
      ? yield* encodeReply(ask.state.reply).pipe(Effect.mapError(mapStorageError('Failed to encode ask reply')))
      : null
    const cancelJson = ask.state._tag === 'Cancelled'
      ? yield* encodeCancel(ask.state.cancel).pipe(Effect.mapError(mapStorageError('Failed to encode ask cancel')))
      : null
    yield* sql`
      UPDATE asks
      SET version = ${ask.version},
          status = ${ask.state._tag},
          reply_json = ${replyJson},
          cancel_json = ${cancelJson},
          updated_at = ${ask.updatedAt}
      WHERE ask_id = ${ask.askId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update ask')))
  })

  const getFollowup = Effect.fn('storage/collaboration/getFollowup')(function* (followupId: FollowupId) {
    const rows = yield* sql`SELECT * FROM followups WHERE followup_id = ${followupId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query followup')),
    )
    const row = yield* decodeFollowupOpt(rows)
    if (Option.isNone(row))
      return Option.none<Followup>()
    const followup = yield* rowToFollowup(row.value)
    return Option.some(followup)
  })

  const listUnresolvedFollowups = Effect.fn('storage/collaboration/listUnresolvedFollowups')(function* () {
    const rows = yield* sql`
      SELECT * FROM followups WHERE status != 'resolved' ORDER BY created_at ASC, followup_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list unresolved followups')))
    const decoded = yield* decodeFollowups(rows)
    return yield* Effect.forEach(decoded, rowToFollowup)
  })

  const listUnresolvedFollowupsForMate = Effect.fn('storage/collaboration/listUnresolvedFollowupsForMate')(function* (
    mateId: MateId,
  ) {
    const rows = yield* sql`
      SELECT * FROM followups
      WHERE owner_station_tag = 'Mate' AND owner_mate_id = ${mateId} AND status != 'resolved'
      ORDER BY created_at ASC, followup_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list unresolved followups for mate')))
    const decoded = yield* decodeFollowups(rows)
    return yield* Effect.forEach(decoded, rowToFollowup)
  })

  const listUnresolvedFollowupsByTrack = Effect.fn('storage/collaboration/listUnresolvedFollowupsByTrack')(function* (
    trackId: TrackId,
  ) {
    const rows = yield* sql`
      SELECT * FROM followups
      WHERE track_id = ${trackId} AND status != 'resolved'
      ORDER BY created_at ASC, followup_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list unresolved followups for track')))
    const decoded = yield* decodeFollowups(rows)
    return yield* Effect.forEach(decoded, rowToFollowup)
  })

  const insertFollowup = Effect.fn('storage/collaboration/insertFollowup')(function* (followup: Followup) {
    const ownerMateId = followup.owner._tag === 'Mate'
      ? followup.owner.mateId
      : null
    yield* sql`
      INSERT INTO followups (
        followup_id, ask_id, owner_station_tag, owner_mate_id, track_id,
        summary, reply_quote, status, disposition, linked_coord_id, linked_deliver_id,
        created_at, updated_at
      ) VALUES (
        ${followup.followupId},
        ${followup.askId},
        ${followup.owner._tag},
        ${ownerMateId},
        ${followup.trackId ?? null},
        ${followup.summary},
        ${followup.replyQuote},
        ${followup.status},
        ${followup.disposition ?? null},
        ${followup.linkedCoordId ?? null},
        ${followup.linkedDeliverId ?? null},
        ${followup.createdAt},
        ${followup.updatedAt}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert followup')))
  })

  const updateFollowup = Effect.fn('storage/collaboration/updateFollowup')(function* (followup: Followup) {
    yield* sql`
      UPDATE followups
      SET status = ${followup.status},
          disposition = ${followup.disposition ?? null},
          linked_coord_id = ${followup.linkedCoordId ?? null},
          linked_deliver_id = ${followup.linkedDeliverId ?? null},
          updated_at = ${followup.updatedAt}
      WHERE followup_id = ${followup.followupId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update followup')))
  })

  const getCoord = Effect.fn('storage/collaboration/getCoord')(function* (coordId: CoordId) {
    const rows = yield* sql`SELECT * FROM coordinations WHERE coord_id = ${coordId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query coordination')),
    )
    const row = yield* decodeCoordOpt(rows)
    if (Option.isNone(row))
      return Option.none<Coordination>()
    const coord = yield* rowToCoord(row.value)
    return Option.some(coord)
  })

  const listOpenCoords = Effect.fn('storage/collaboration/listOpenCoords')(function* () {
    const rows = yield* sql`
      SELECT * FROM coordinations WHERE status = 'Open' ORDER BY created_at ASC, coord_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list open coordinations')))
    const decoded = yield* decodeCoords(rows)
    return yield* Effect.forEach(decoded, rowToCoord)
  })

  const listOpenCoordsForMate = Effect.fn('storage/collaboration/listOpenCoordsForMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM coordinations
      WHERE requester_mate_id = ${mateId} AND status = 'Open'
      ORDER BY created_at ASC, coord_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list open coordinations for mate')))
    const decoded = yield* decodeCoords(rows)
    return yield* Effect.forEach(decoded, rowToCoord)
  })

  const listOpenCoordsByTrack = Effect.fn('storage/collaboration/listOpenCoordsByTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM coordinations
      WHERE track_id = ${trackId} AND status = 'Open'
      ORDER BY created_at ASC, coord_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list open coordinations for track')))
    const decoded = yield* decodeCoords(rows)
    return yield* Effect.forEach(decoded, rowToCoord)
  })

  const insertCoord = Effect.fn('storage/collaboration/insertCoord')(function* (coord: Coordination) {
    yield* sql`
      INSERT INTO coordinations (
        coord_id, requester_mate_id, track_id, summary, related_ask_id,
        status, response, cancel_reason, created_at, updated_at
      ) VALUES (
        ${coord.coordId},
        ${coord.requesterMateId},
        ${coord.trackId ?? null},
        ${coord.summary},
        ${coord.relatedAskId ?? null},
        'Open',
        NULL,
        NULL,
        ${coord.createdAt},
        ${coord.updatedAt}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert coordination')))
  })

  const updateCoord = Effect.fn('storage/collaboration/updateCoord')(function* (coord: Coordination) {
    const response = coord.state._tag === 'Responded'
      ? coord.state.response
      : null
    const cancelReason = coord.state._tag === 'Cancelled'
      ? coord.state.reason
      : null
    yield* sql`
      UPDATE coordinations
      SET status = ${coord.state._tag},
          response = ${response},
          cancel_reason = ${cancelReason},
          updated_at = ${coord.updatedAt}
      WHERE coord_id = ${coord.coordId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update coordination')))
  })

  const getAskQuestionMap = Effect.fn('storage/collaboration/getAskQuestionMap')(function* (
    askIds: ReadonlyArray<AskId>,
  ) {
    const map = new Map<string, Text>()
    const unique = new Set<AskId>(askIds)
    for (const askId of unique) {
      const askOpt = yield* getAsk(askId)
      if (Option.isSome(askOpt))
        map.set(askId, askOpt.value.question)
    }
    return map
  })

  return {
    getAsk,
    listAsks,
    listOpenAsksForMate,
    listOpenAsksByTrack,
    insertAsk,
    updateAsk,
    getFollowup,
    listUnresolvedFollowups,
    listUnresolvedFollowupsForMate,
    listUnresolvedFollowupsByTrack,
    insertFollowup,
    updateFollowup,
    getCoord,
    listOpenCoords,
    listOpenCoordsForMate,
    listOpenCoordsByTrack,
    insertCoord,
    updateCoord,
    getAskQuestionMap,
  } as const
}
