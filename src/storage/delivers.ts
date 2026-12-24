import type { StorageBase } from './internal'
import type { Deliver, DeliverId, MateId, TrackId } from '@/wire'
import { Effect, Option, Schema } from 'effect'
import {
  DeliverId as DeliverIdSchema,
  DeliverProgressEntry,
  DeliverRecipient,
  DeliverState,
  Fault,
  MateId as MateIdSchema,
  Nat,
  Text,
  TrackId as TrackIdSchema,
} from '@/wire'
import { decodeOneOptionStrict, decodeRowsStrict, mapStorageError } from './internal'

const TextArrayJson = Schema.Array(Text).pipe(Schema.fromJsonString)
const ProgressionJson = Schema.Array(DeliverProgressEntry).pipe(Schema.fromJsonString)
const DeliverStateJson = Schema.fromJsonString(DeliverState)

const DeliverRow = Schema.Struct({
  deliver_id: DeliverIdSchema,
  track_id: TrackIdSchema,
  mate_id: MateIdSchema,
  recipient: DeliverRecipient,
  body: Text,
  evidence_json: TextArrayJson,
  assumptions_json: TextArrayJson,
  rework_of: Schema.NullOr(DeliverIdSchema),
  progression_json: ProgressionJson,
  status: Schema.Literals([
    'Open',
    'Accepted',
    'Rejected',
    'Cancelled',
  ]),
  state_json: DeliverStateJson,
  created_at: Nat,
  updated_at: Nat,
})

function rowToDeliver(row: typeof DeliverRow.Type): Effect.Effect<Deliver, Fault> {
  if (row.status !== row.state_json._tag) {
    return Effect.fail(
      Fault.make({
        code: 'INTERNAL',
        message: `Corrupt deliver row ${row.deliver_id}: status (${row.status}) disagrees with state_json (${row.state_json._tag}).`,
      }),
    )
  }
  return Effect.succeed({
    deliverId: row.deliver_id,
    trackId: row.track_id,
    mateId: row.mate_id,
    to: row.recipient,
    body: row.body,
    evidence: row.evidence_json,
    assumptions: row.assumptions_json,
    progression: row.progression_json,
    state: row.state_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.rework_of !== null
      ? { reworkOf: row.rework_of }
      : {}),
  })
}

export function makeDeliversAccess(base: StorageBase) {
  const { sql } = base
  const encodeTextArray = Schema.encodeEffect(TextArrayJson)
  const encodeProgression = Schema.encodeEffect(ProgressionJson)
  const encodeState = Schema.encodeEffect(DeliverStateJson)
  const decodeDeliverOpt = decodeOneOptionStrict(DeliverRow, 'Failed to decode deliver row')
  const decodeDelivers = decodeRowsStrict(DeliverRow, 'Failed to decode deliver rows')

  const getDeliver = Effect.fn('storage/delivers/getDeliver')(function* (deliverId: DeliverId) {
    const rows = yield* sql`SELECT * FROM delivers WHERE deliver_id = ${deliverId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query deliver')),
    )
    const row = yield* decodeDeliverOpt(rows)
    if (Option.isNone(row))
      return Option.none<Deliver>()
    const deliver = yield* rowToDeliver(row.value)
    return Option.some(deliver)
  })

  const listDelivers = Effect.fn('storage/delivers/listDelivers')(function* () {
    const rows = yield* sql`SELECT * FROM delivers ORDER BY created_at ASC, deliver_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list delivers')),
    )
    const decoded = yield* decodeDelivers(rows)
    return yield* Effect.forEach(decoded, rowToDeliver)
  })

  const listDeliversByTrack = Effect.fn('storage/delivers/listDeliversByTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM delivers WHERE track_id = ${trackId} ORDER BY created_at ASC, deliver_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list track delivers')))
    const decoded = yield* decodeDelivers(rows)
    return yield* Effect.forEach(decoded, rowToDeliver)
  })

  const listDeliversByMate = Effect.fn('storage/delivers/listDeliversByMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM delivers WHERE mate_id = ${mateId} ORDER BY created_at ASC, deliver_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list mate delivers')))
    const decoded = yield* decodeDelivers(rows)
    return yield* Effect.forEach(decoded, rowToDeliver)
  })

  const insertDeliver = Effect.fn('storage/delivers/insertDeliver')(function* (deliver: Deliver) {
    const evidenceJson = yield* encodeTextArray(deliver.evidence).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver evidence')),
    )
    const assumptionsJson = yield* encodeTextArray(deliver.assumptions).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver assumptions')),
    )
    const progressionJson = yield* encodeProgression(deliver.progression).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver progression')),
    )
    const stateJson = yield* encodeState(deliver.state).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver state')),
    )
    yield* sql`
      INSERT INTO delivers (
        deliver_id, track_id, mate_id, recipient, body,
        evidence_json, assumptions_json, rework_of, progression_json,
        status, state_json, created_at, updated_at
      ) VALUES (
        ${deliver.deliverId},
        ${deliver.trackId},
        ${deliver.mateId},
        ${deliver.to},
        ${deliver.body},
        ${evidenceJson},
        ${assumptionsJson},
        ${deliver.reworkOf ?? null},
        ${progressionJson},
        ${deliver.state._tag},
        ${stateJson},
        ${deliver.createdAt},
        ${deliver.updatedAt}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert deliver')))
  })

  const updateDeliver = Effect.fn('storage/delivers/updateDeliver')(function* (deliver: Deliver) {
    const evidenceJson = yield* encodeTextArray(deliver.evidence).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver evidence')),
    )
    const progressionJson = yield* encodeProgression(deliver.progression).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver progression')),
    )
    const stateJson = yield* encodeState(deliver.state).pipe(
      Effect.mapError(mapStorageError('Failed to encode deliver state')),
    )
    yield* sql`
      UPDATE delivers
      SET evidence_json = ${evidenceJson},
          progression_json = ${progressionJson},
          status = ${deliver.state._tag},
          state_json = ${stateJson},
          updated_at = ${deliver.updatedAt}
      WHERE deliver_id = ${deliver.deliverId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update deliver')))
  })

  return {
    getDeliver,
    listDelivers,
    listDeliversByTrack,
    listDeliversByMate,
    insertDeliver,
    updateDeliver,
  } as const
}
