import type { StorageBase } from './internal'
import type { AuditEntry, Caller, FirstmateLease, MateId, OpId, TrackId } from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import {
  AuditSeq,
  Caller as CallerSchema,
  Fault,
  Generation as GenerationSchema,
  MateId as MateIdSchema,
  Nat,
  OpId as OpIdSchema,
  STRICT_PARSE_OPTIONS,
  Text as TextSchema,
  TrackId as TrackIdSchema,
} from '@/wire'
import { decodeOneOptionStrict, decodeOneStrict, decodeRowsStrict, mapStorageError } from './internal'

const CallerOrNullJson = CallerSchema.pipe(Schema.NullOr, Schema.fromJsonString)
const UnknownJson = Schema.fromJsonString(Schema.Unknown)

const OperationRow = Schema.Struct({
  seq: AuditSeq,
  op_id: OpIdSchema,
  verb: Schema.String,
  request_fingerprint: Schema.String,
  response_json: Schema.String,
  at: Nat,
})

const LeaseRow = Schema.Struct({
  lease_gen: GenerationSchema,
  holder_id: TextSchema,
  session_file: Schema.NullOr(TextSchema),
  acquired_at: Nat,
})

const MaxSeqRow = Schema.Struct({
  max_seq: Schema.NullOr(Nat),
})

const SeqRow = Schema.Struct({
  seq: AuditSeq,
})

const CountRow = Schema.Struct({
  count: Nat,
})

const AuditRow = Schema.Struct({
  seq: AuditSeq,
  verb: Schema.String,
  mate_id: Schema.NullOr(MateIdSchema),
  track_id: Schema.NullOr(TrackIdSchema),
  caller_json: CallerOrNullJson,
  payload_json: UnknownJson,
  at: Nat,
})

interface AuditEntryInput {
  readonly verb: string
  readonly mateId?: MateId | undefined
  readonly trackId?: TrackId | undefined
  readonly caller: Option.Option<Caller>
  readonly payload: unknown
}

export function makeOperationsAccess(base: StorageBase, maxOperations: number) {
  const { sql, nowMillis } = base
  const encodeCallerOrNull = Schema.encodeEffect(CallerOrNullJson)
  const encodeUnknownJson = Schema.encodeEffect(UnknownJson)
  const decodeOperationOpt = decodeOneOptionStrict(OperationRow, 'Failed to decode operation row')
  const decodeLeaseOpt = decodeOneOptionStrict(LeaseRow, 'Failed to decode lease row')
  const decodeMaxSeq = decodeOneStrict(MaxSeqRow, 'Failed to decode audit max seq')
  const decodeSeq = decodeOneStrict(SeqRow, 'Failed to decode audit seq')
  const decodeCount = decodeOneStrict(CountRow, 'Failed to decode count')
  const decodeAuditRows = decodeRowsStrict(AuditRow, 'Failed to decode audit rows')

  const getRevision = Effect.fn('storage/operations/getRevision')(function* () {
    const rows = yield* sql`SELECT MAX(seq) AS max_seq FROM audit`.pipe(
      Effect.mapError(mapStorageError('Failed to read audit revision')),
    )
    const row = yield* decodeMaxSeq(rows)
    if (row.max_seq !== null)
      return row.max_seq
    return yield* Schema.decodeEffect(Nat)(0).pipe(Effect.mapError(mapStorageError('Invalid zero revision')))
  })

  const getActiveLeaseFull = Effect.fn('storage/operations/getActiveLeaseFull')(function* () {
    const rows = yield* sql`SELECT lease_gen, holder_id, session_file, acquired_at FROM leases WHERE slot = 'firstmate'`.pipe(
      Effect.mapError(mapStorageError('Failed to read active Firstmate lease')),
    )
    const row = yield* decodeLeaseOpt(rows)
    return Option.map(row, (r): FirstmateLease => ({
      leaseGen: r.lease_gen,
      holderId: r.holder_id,
      ...(r.session_file !== null
        ? { sessionFile: r.session_file }
        : {}),
      acquiredAt: r.acquired_at,
    }))
  })

  const getActiveLease = Effect.fn('storage/operations/getActiveLease')(function* () {
    const lease = yield* getActiveLeaseFull()
    return Option.map(lease, l => l.leaseGen)
  })

  const upsertLease = Effect.fn('storage/operations/upsertLease')(function* (lease: FirstmateLease) {
    yield* sql`
      INSERT INTO leases (slot, lease_gen, holder_id, session_file, acquired_at)
      VALUES ('firstmate', ${lease.leaseGen}, ${lease.holderId}, ${lease.sessionFile ?? null}, ${lease.acquiredAt})
      ON CONFLICT(slot) DO UPDATE SET
        lease_gen = excluded.lease_gen,
        holder_id = excluded.holder_id,
        session_file = excluded.session_file,
        acquired_at = excluded.acquired_at
    `.pipe(Effect.mapError(mapStorageError('Failed to upsert Firstmate lease')))
  })

  const deleteLease = Effect.fn('storage/operations/deleteLease')(function* () {
    const deleted = yield* sql`
      DELETE FROM leases WHERE slot = 'firstmate' RETURNING slot
    `.pipe(Effect.mapError(mapStorageError('Failed to delete Firstmate lease')))
    return deleted.length > 0
  })

  const appendAudit = Effect.fn('storage/operations/appendAudit')(function* (input: AuditEntryInput) {
    const at = yield* nowMillis
    const callerValue = Option.getOrNull(input.caller)
    const callerJson = yield* encodeCallerOrNull(callerValue).pipe(
      Effect.mapError(mapStorageError('Failed to encode audit caller')),
    )
    const payloadJson = yield* encodeUnknownJson(input.payload).pipe(
      Effect.mapError(mapStorageError('Failed to encode audit payload')),
    )
    const rows = yield* sql`
      INSERT INTO audit (verb, mate_id, track_id, caller_json, payload_json, at)
      VALUES (${input.verb}, ${input.mateId ?? null}, ${input.trackId ?? null}, ${callerJson}, ${payloadJson}, ${at})
      RETURNING seq
    `.pipe(Effect.mapError(mapStorageError('Failed to append audit record')))
    const decoded = yield* decodeSeq(rows)
    return decoded.seq
  })

  const lookupOperation = <S extends Schema.Constraint>(options: {
    readonly opId: OpId
    readonly verb: string
    readonly fingerprint: unknown
    readonly responseSchema: S
  }): Effect.Effect<Option.Option<S['Type']>, Fault, S['DecodingServices']> =>
    Effect.gen(function* () {
      const fingerprintJson = yield* encodeUnknownJson(options.fingerprint).pipe(
        Effect.mapError(mapStorageError('Failed to encode operation fingerprint')),
      )
      const rows = yield* sql`SELECT * FROM operations WHERE op_id = ${options.opId}`.pipe(
        Effect.mapError(mapStorageError('Failed to query idempotent operation')),
      )
      const existing = yield* decodeOperationOpt(rows)
      if (Option.isNone(existing))
        return Option.none<S['Type']>()
      const record = existing.value
      if (record.verb !== options.verb || record.request_fingerprint !== fingerprintJson) {
        return yield* Fault.make({
          code: 'IDEMPOTENCY_MISMATCH',
          message: `Operation ${options.opId} already recorded with different verb or parameters`,
        })
      }
      const decoded = yield* Schema.decodeEffect(
        Schema.fromJsonString(options.responseSchema),
        STRICT_PARSE_OPTIONS,
      )(record.response_json).pipe(
        Effect.mapError(mapStorageError('Failed to decode cached operation response')),
      )
      return Option.some(decoded)
    })

  const runIdempotent = <S extends Schema.Constraint, E, R>(options: {
    readonly opId: OpId
    readonly verb: string
    readonly fingerprint: unknown
    readonly responseSchema: S
    readonly execute: Effect.Effect<S['Type'], E, R>
  }): Effect.Effect<S['Type'], E | Fault, R | S['EncodingServices'] | S['DecodingServices']> =>
    Effect.gen(function* () {
      const cached = yield* lookupOperation(options)
      if (Option.isSome(cached))
        return cached.value

      const fingerprintJson = yield* encodeUnknownJson(options.fingerprint).pipe(
        Effect.mapError(mapStorageError('Failed to encode operation fingerprint')),
      )
      const result = yield* options.execute
      const responseJson = yield* Schema.encodeEffect(Schema.fromJsonString(options.responseSchema))(
        result,
      ).pipe(Effect.mapError(mapStorageError('Failed to encode operation response')))
      const at = yield* nowMillis
      yield* sql`
        INSERT INTO operations (op_id, verb, request_fingerprint, response_json, at)
        VALUES (${options.opId}, ${options.verb}, ${fingerprintJson}, ${responseJson}, ${at})
      `.pipe(Effect.mapError(mapStorageError('Failed to persist operation receipt')))

      yield* sql`
        DELETE FROM operations
        WHERE seq <= (
          SELECT seq FROM operations ORDER BY seq DESC LIMIT 1 OFFSET ${maxOperations}
        )
      `.pipe(Effect.mapError(mapStorageError('Failed to prune operations sliding window')))

      return result
    })

  const listAuditPaginated = Effect.fn('storage/operations/listAuditPaginated')(function* (options: {
    readonly afterSeq?: number | undefined
    readonly limit?: number | undefined
    readonly mateId?: MateId | undefined
    readonly trackId?: TrackId | undefined
    readonly order?: 'asc' | 'desc' | undefined
  }) {
    const afterSeq = Math.max(0, options.afterSeq ?? 0)
    const limit = Math.min(200, Math.max(1, options.limit ?? 50))
    const desc = options.order === 'desc'
    const rows = options.trackId !== undefined
      ? (desc
          ? yield* sql`
              SELECT * FROM audit
              WHERE seq > ${afterSeq} AND track_id = ${options.trackId}
              ORDER BY seq DESC
              LIMIT ${limit}
            `.pipe(Effect.mapError(mapStorageError('Failed to list track audit')))
          : yield* sql`
              SELECT * FROM audit
              WHERE seq > ${afterSeq} AND track_id = ${options.trackId}
              ORDER BY seq ASC
              LIMIT ${limit}
            `.pipe(Effect.mapError(mapStorageError('Failed to list track audit'))))
      : options.mateId !== undefined
        ? (desc
            ? yield* sql`
                SELECT * FROM audit
                WHERE seq > ${afterSeq} AND mate_id = ${options.mateId}
                ORDER BY seq DESC
                LIMIT ${limit}
              `.pipe(Effect.mapError(mapStorageError('Failed to list mate audit')))
            : yield* sql`
                SELECT * FROM audit
                WHERE seq > ${afterSeq} AND mate_id = ${options.mateId}
                ORDER BY seq ASC
                LIMIT ${limit}
              `.pipe(Effect.mapError(mapStorageError('Failed to list mate audit'))))
        : (desc
            ? yield* sql`
                SELECT * FROM audit
                WHERE seq > ${afterSeq}
                ORDER BY seq DESC
                LIMIT ${limit}
              `.pipe(Effect.mapError(mapStorageError('Failed to list audit')))
            : yield* sql`
                SELECT * FROM audit
                WHERE seq > ${afterSeq}
                ORDER BY seq ASC
                LIMIT ${limit}
              `.pipe(Effect.mapError(mapStorageError('Failed to list audit'))))
    const decoded = yield* decodeAuditRows(rows)
    return Array.map(decoded, (row): AuditEntry => ({
      seq: row.seq,
      verb: row.verb,
      caller: row.caller_json,
      payload: row.payload_json,
      at: row.at,
      ...(row.mate_id !== null
        ? { mateId: row.mate_id }
        : {}),
      ...(row.track_id !== null
        ? { trackId: row.track_id }
        : {}),
    }))
  })

  const countOperations = Effect.fn('storage/operations/countOperations')(function* () {
    const rows = yield* sql`SELECT COUNT(*) AS count FROM operations`.pipe(
      Effect.mapError(mapStorageError('Failed to count operations')),
    )
    const row = yield* decodeCount(rows)
    return row.count
  })

  return {
    getRevision,
    getActiveLease,
    getActiveLeaseFull,
    upsertLease,
    deleteLease,
    appendAudit,
    listAuditPaginated,
    lookupOperation,
    runIdempotent,
    countOperations,
  } as const
}
