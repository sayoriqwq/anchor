import type { SessionKey, StationKey } from '@/core/keys'
import type { WakeWithHandoverNotes } from '@/core/transitions'
import type {
  Assignment,
  AssignmentState,
  Caller,
  Decision,
  Generation,
  Notice,
  OpId,
  Text,
  Track,
  TrackId,
  WakeId,
  WakeJob,
  WakeStatus,
  WorkspaceId,
} from '@/wire'
import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-node'
import { Array, Clock, Effect, Option, Schema } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient, SqlError } from 'effect/sql'
import { extractPiSessionFile } from '@/core/auth'
import { hostSessionKey, stationKey } from '@/core/keys'
import {
  AssignmentState as AssignmentStateSchema,
  AuditSeq,
  Caller as CallerSchema,
  DecisionId,
  Fault,
  Generation as GenerationSchema,
  Id,
  Nat,
  OpId as OpIdSchema,
  Pending as PendingSchema,
  STRICT_PARSE_OPTIONS,
  Text as TextSchema,
  TrackId as TrackIdSchema,
  TrackStatus,
  WakeCause,
  WakeId as WakeIdSchema,
  WakeStatus as WakeStatusSchema,
  WakeTarget,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'
import { anchorMigrationsLoader } from './migrations'

export type ReactivityTopic
  = | 'tracks'
    | 'assignments'
    | 'decisions'
    | 'pendings'
    | 'wakes'
    | 'notices'
    | 'audit'

export const ALL_REACTIVITY_TOPICS: ReadonlyArray<ReactivityTopic> = [
  'tracks',
  'assignments',
  'decisions',
  'pendings',
  'wakes',
  'notices',
  'audit',
]

const OPERATIONS_WINDOW_SIZE = 1000

export function reactivityKey(workspaceId: WorkspaceId, topic: ReactivityTopic): string {
  return `ws:${workspaceId}:${topic}`
}

const AssignmentStateJson = Schema.fromJsonString(AssignmentStateSchema)
const CallerOrNullJson = CallerSchema.pipe(Schema.NullOr, Schema.fromJsonString)
const UnknownJson = Schema.fromJsonString(Schema.Unknown)
const PendingJson = Schema.fromJsonString(PendingSchema)
const WakeTargetJson = Schema.fromJsonString(WakeTarget)
const WakeCauseJson = Schema.fromJsonString(WakeCause)
const WakeStatusJson = Schema.fromJsonString(WakeStatusSchema)
const HandoverNotesJson = Schema.Array(TextSchema).pipe(Schema.fromJsonString)

const TrackRow = Schema.Struct({
  track_id: TrackIdSchema,
  title: TextSchema,
  standing: Schema.Literals([0, 1]),
  status: TrackStatus,
  summary: Schema.NullOr(TextSchema),
  created_at: Nat,
  updated_at: Nat,
})

const AssignmentRow = Schema.Struct({
  track_id: TrackIdSchema,
  generation: GenerationSchema,
  state_json: AssignmentStateJson,
  session_key: Schema.NullOr(Schema.String),
  updated_at: Nat,
})

const DecisionRow = Schema.Struct({
  decision_id: DecisionId,
  track_id: TrackIdSchema,
  quote: TextSchema,
  note: Schema.NullOr(TextSchema),
  heavy: Schema.Literals([0, 1]),
  supersedes: Schema.NullOr(DecisionId),
  at: Nat,
})

const PendingRow = Schema.Struct({
  payload_json: PendingJson,
})

const WakeRow = Schema.Struct({
  wake_id: WakeIdSchema,
  station_key: Schema.String,
  track_id: Schema.NullOr(TrackIdSchema),
  target_generation: GenerationSchema,
  target_json: WakeTargetJson,
  cause_json: WakeCauseJson,
  message: TextSchema,
  urgent: Schema.Literals([0, 1]),
  status_tag: Schema.Literals([
    'Queued',
    'Sending',
    'UnknownCheck',
    'NeedsRelay',
  ]),
  status_json: WakeStatusJson,
  handover_notes_json: HandoverNotesJson,
  created_at: Nat,
  updated_at: Nat,
})

const NoticeRow = Schema.Struct({
  notice_id: Id,
  workspace_id: WorkspaceIdSchema,
  track_id: Schema.NullOr(TrackIdSchema),
  kind: TextSchema,
  summary: TextSchema,
  evidence: TextSchema,
  acked_at: Schema.NullOr(Nat),
  created_at: Nat,
})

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

function mapStorageError(context: string) {
  return (err: unknown): Fault => {
    if (SqlError.isSqlError(err)) {
      const reasonTag = err.reason._tag
      if (reasonTag === 'ConstraintError' || reasonTag === 'UniqueViolation') {
        return Fault.make({
          code: 'CONFLICT',
          message: `${context}: ${err.message}`,
        })
      }
      if (reasonTag === 'LockTimeoutError' || reasonTag === 'DeadlockError' || reasonTag === 'SerializationError') {
        return Fault.make({
          code: 'UNAVAILABLE',
          message: `${context}: ${err.message}`,
        })
      }
      return Fault.make({
        code: 'INTERNAL',
        message: `${context}: ${err.message}`,
      })
    }
    const msg = typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string'
      ? err.message
      : String(err)
    return Fault.make({
      code: 'INTERNAL',
      message: `${context}: ${msg}`,
    })
  }
}

function decodeRowsStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<Array<S['Type']>, Fault, S['DecodingServices']> =>
    Effect.forEach(rows, row => decode(row).pipe(Effect.mapError(mapStorageError(context))))
}

function decodeOneOptionStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<Option.Option<S['Type']>, Fault, S['DecodingServices']> => {
    const first = rows[0]
    if (first === undefined)
      return Effect.succeedNone
    return decode(first).pipe(
      Effect.mapBoth({
        onSuccess: Option.some,
        onFailure: mapStorageError(context),
      }),
    )
  }
}

function decodeOneStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<S['Type'], Fault, S['DecodingServices']> => {
    const first = rows[0]
    if (first === undefined)
      return Effect.fail(Fault.make({ code: 'INTERNAL', message: `${context}: expected at least 1 row` }))
    return decode(first).pipe(Effect.mapError(mapStorageError(context)))
  }
}

function rowToTrack(row: typeof TrackRow.Type): Track {
  return row.summary === null
    ? {
        trackId: row.track_id,
        title: row.title,
        standing: row.standing === 1,
        status: row.status,
      }
    : {
        trackId: row.track_id,
        title: row.title,
        standing: row.standing === 1,
        status: row.status,
        summary: row.summary,
      }
}

function rowToAssignment(row: typeof AssignmentRow.Type): Assignment {
  return {
    trackId: row.track_id,
    generation: row.generation,
    state: row.state_json,
    updatedAt: row.updated_at,
  }
}

function rowToDecision(row: typeof DecisionRow.Type): Decision {
  return {
    decisionId: row.decision_id,
    trackId: row.track_id,
    quote: row.quote,
    heavy: row.heavy === 1,
    at: row.at,
    ...(row.note !== null
      ? { note: row.note }
      : {}),
    ...(row.supersedes !== null
      ? { supersedes: row.supersedes }
      : {}),
  }
}

function decodeConsistentWakeRow(row: typeof WakeRow.Type): Effect.Effect<WakeWithHandoverNotes, Fault> {
  if (row.status_tag !== row.status_json._tag) {
    return Effect.fail(
      Fault.make({
        code: 'INTERNAL',
        message: `Corrupt wake row ${row.wake_id}: status_tag (${row.status_tag}) disagrees with status_json (${row.status_json._tag}).`,
      }),
    )
  }
  const expectedStationKey = stationKey(row.target_json)
  if (row.station_key !== expectedStationKey) {
    return Effect.fail(
      Fault.make({
        code: 'INTERNAL',
        message: `Corrupt wake row ${row.wake_id}: station_key (${row.station_key}) disagrees with target_json (${expectedStationKey}).`,
      }),
    )
  }
  if (row.target_json._tag === 'Mate') {
    if (row.track_id !== row.target_json.trackId || row.target_generation !== row.target_json.generation) {
      return Effect.fail(
        Fault.make({
          code: 'INTERNAL',
          message: `Corrupt wake row ${row.wake_id}: track/generation columns disagree with Mate target_json.`,
        }),
      )
    }
  }
  else {
    if (row.track_id !== null || row.target_generation !== row.target_json.leaseGen) {
      return Effect.fail(
        Fault.make({
          code: 'INTERNAL',
          message: `Corrupt wake row ${row.wake_id}: track/generation columns disagree with Firstmate target_json.`,
        }),
      )
    }
  }
  return Effect.succeed({
    wake: {
      wakeId: row.wake_id,
      target: row.target_json,
      cause: row.cause_json,
      message: row.message,
      urgent: row.urgent === 1,
      status: row.status_json,
    },
    handoverNotes: row.handover_notes_json,
  })
}

function rowToNotice(row: typeof NoticeRow.Type): Notice {
  return {
    noticeId: row.notice_id,
    workspace: row.workspace_id,
    kind: row.kind,
    summary: row.summary,
    evidence: row.evidence,
    ...(row.track_id !== null
      ? { trackId: row.track_id }
      : {}),
  }
}

function assignmentSessionKey(state: AssignmentState): SessionKey | null {
  switch (state._tag) {
    case 'Managed':
      return hostSessionKey(state.handle.binding)
    case 'Companion':
      return hostSessionKey(state.binding)
    case 'Unbound':
      return null
  }
}

export interface AuditEntryInput {
  readonly verb: string
  readonly trackId?: TrackId | undefined
  readonly caller: Option.Option<Caller>
  readonly payload: unknown
}

export interface OpenWorkspaceStoreOptions {
  readonly workspaceId: WorkspaceId
  readonly dbPath: string
  readonly operationsWindow?: number | undefined
}

export const acquireExclusiveSqliteLock = Effect.fn('storage/store/acquireExclusiveSqliteLock')(function* (
  lockPath: string,
  ownerPid: Nat,
) {
  const lockSql = yield* SqliteClient.make({
    filename: lockPath,
    disableWAL: true,
    busyTimeout: 0,
  }).pipe(
    Effect.mapError(err =>
      err.reason._tag === 'LockTimeoutError'
        ? Fault.make({ code: 'CONFLICT', message: `Daemon lock ${lockPath} is held by another process.` })
        : mapStorageError('Failed to open daemon exclusive lock')(err),
    ),
  )

  yield* lockSql`PRAGMA locking_mode = EXCLUSIVE`.pipe(
    Effect.mapError(err =>
      err.reason._tag === 'LockTimeoutError'
        ? Fault.make({ code: 'CONFLICT', message: `Daemon lock ${lockPath} is held by another process.` })
        : mapStorageError('Failed to set exclusive locking mode on daemon lock')(err),
    ),
  )

  yield* lockSql
    .withTransaction(
      Effect.gen(function* () {
        yield* lockSql`
          CREATE TABLE IF NOT EXISTS daemon_lock (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            pid INTEGER NOT NULL
          )
        `
        yield* lockSql`
          INSERT OR REPLACE INTO daemon_lock (id, pid) VALUES (1, ${ownerPid})
        `
      }),
    )
    .pipe(
      Effect.mapError(err =>
        err.reason._tag === 'LockTimeoutError'
          ? Fault.make({ code: 'CONFLICT', message: `Anchor daemon is already running (lock ${lockPath} busy).` })
          : mapStorageError('Failed to acquire exclusive daemon lock')(err),
      ),
    )
})

export const openWorkspaceStore = Effect.fn('storage/store/openWorkspaceStore')(function* (
  options: OpenWorkspaceStoreOptions,
) {
  const { workspaceId, dbPath } = options
  const maxOperations = options.operationsWindow ?? OPERATIONS_WINDOW_SIZE
  const sql = yield* SqliteClient.make({ filename: dbPath }).pipe(
    Effect.mapError(mapStorageError('Failed to open workspace SQLite database')),
  )

  yield* sql`PRAGMA foreign_keys = ON`.pipe(
    Effect.mapError(mapStorageError('Failed to enable SQLite foreign_keys')),
  )

  yield* sql`PRAGMA recursive_triggers = ON`.pipe(
    Effect.mapError(mapStorageError('Failed to enable SQLite recursive_triggers')),
  )

  yield* SqliteMigrator.run({ loader: anchorMigrationsLoader }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(mapStorageError('Failed to run workspace SQLite migrations')),
  )

  const encodeAssignmentState = Schema.encodeEffect(AssignmentStateJson)
  const encodeCallerOrNull = Schema.encodeEffect(CallerOrNullJson)
  const encodeUnknownJson = Schema.encodeEffect(UnknownJson)
  const encodeWakeTarget = Schema.encodeEffect(WakeTargetJson)
  const encodeWakeCause = Schema.encodeEffect(WakeCauseJson)
  const encodeWakeStatus = Schema.encodeEffect(WakeStatusJson)
  const encodeHandoverNotes = Schema.encodeEffect(HandoverNotesJson)

  const decodeTrackOpt = decodeOneOptionStrict(TrackRow, 'Failed to decode track row')
  const decodeTracks = decodeRowsStrict(TrackRow, 'Failed to decode track rows')
  const decodeAssignmentOpt = decodeOneOptionStrict(AssignmentRow, 'Failed to decode assignment row')
  const decodeAssignments = decodeRowsStrict(AssignmentRow, 'Failed to decode assignment rows')
  const decodeDecisions = decodeRowsStrict(DecisionRow, 'Failed to decode decision rows')
  const decodePendings = decodeRowsStrict(PendingRow, 'Failed to decode pending rows')
  const decodeWakeOpt = decodeOneOptionStrict(WakeRow, 'Failed to decode wake row')
  const decodeWakes = decodeRowsStrict(WakeRow, 'Failed to decode wake rows')
  const decodeNoticeOpt = decodeOneOptionStrict(NoticeRow, 'Failed to decode notice row')
  const decodeNotices = decodeRowsStrict(NoticeRow, 'Failed to decode notice rows')
  const decodeOperationOpt = decodeOneOptionStrict(OperationRow, 'Failed to decode operation row')
  const decodeLeaseOpt = decodeOneOptionStrict(LeaseRow, 'Failed to decode lease row')
  const decodeMaxSeq = decodeOneStrict(MaxSeqRow, 'Failed to decode audit max seq')
  const decodeSeq = decodeOneStrict(SeqRow, 'Failed to decode audit seq')
  const decodeCount = decodeOneStrict(CountRow, 'Failed to decode count')

  const nowMillis = Effect.fn('storage/store/nowMillis')(function* () {
    const ms = yield* Clock.currentTimeMillis
    return yield* Schema.decodeEffect(Nat)(Math.max(0, Math.floor(ms))).pipe(
      Effect.mapError(mapStorageError('Invalid clock timestamp')),
    )
  })

  const withWriteTx = <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Fault, R> =>
    sql.withTransaction(body).pipe(
      Effect.mapError((err): E | Fault =>
        SqlError.isSqlError(err)
          ? mapStorageError('SQLite write transaction failed')(err)
          : err,
      ),
    )

  const withReadSnapshot = <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Fault, R> =>
    sql.withTransaction(body).pipe(
      Effect.mapError((err): E | Fault =>
        SqlError.isSqlError(err)
          ? mapStorageError('SQLite snapshot read failed')(err)
          : err,
      ),
    )

  const afterCommit = <R>(effect: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> =>
    sql.afterCommit(effect)

  const invalidate = (
    topics: ReadonlyArray<ReactivityTopic>,
  ): Effect.Effect<void, never, Reactivity.Reactivity> =>
    Reactivity.invalidate(Array.map(topics, topic => reactivityKey(workspaceId, topic)))

  const getRevision = Effect.fn('storage/store/getRevision')(function* () {
    const rows = yield* sql`SELECT MAX(seq) AS max_seq FROM audit`.pipe(
      Effect.mapError(mapStorageError('Failed to read audit revision')),
    )
    const row = yield* decodeMaxSeq(rows)
    if (row.max_seq !== null)
      return row.max_seq
    return yield* Schema.decodeEffect(Nat)(0).pipe(Effect.mapError(mapStorageError('Invalid zero revision')))
  })

  const getActiveLease = Effect.fn('storage/store/getActiveLease')(function* () {
    const rows = yield* sql`SELECT lease_gen FROM leases WHERE slot = 'firstmate'`.pipe(
      Effect.mapError(mapStorageError('Failed to read active Firstmate lease')),
    )
    const row = yield* decodeLeaseOpt(rows)
    return Option.map(row, r => r.lease_gen)
  })

  const appendAudit = Effect.fn('storage/store/appendAudit')(function* (input: AuditEntryInput) {
    const at = yield* nowMillis()
    const callerValue = Option.getOrNull(input.caller)
    const callerJson = yield* encodeCallerOrNull(callerValue).pipe(
      Effect.mapError(mapStorageError('Failed to encode audit caller')),
    )
    const payloadJson = yield* encodeUnknownJson(input.payload).pipe(
      Effect.mapError(mapStorageError('Failed to encode audit payload')),
    )
    const rows = yield* sql`
      INSERT INTO audit (verb, track_id, caller_json, payload_json, at)
      VALUES (${input.verb}, ${input.trackId ?? null}, ${callerJson}, ${payloadJson}, ${at})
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
      const at = yield* nowMillis()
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

  const getTrack = Effect.fn('storage/store/getTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`SELECT * FROM tracks WHERE track_id = ${trackId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query track')),
    )
    const row = yield* decodeTrackOpt(rows)
    return Option.map(row, rowToTrack)
  })

  const listTracks = Effect.fn('storage/store/listTracks')(function* () {
    const rows = yield* sql`SELECT * FROM tracks ORDER BY created_at ASC, track_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list tracks')),
    )
    const decoded = yield* decodeTracks(rows)
    return Array.map(decoded, rowToTrack)
  })

  const insertTrack = Effect.fn('storage/store/insertTrack')(function* (track: Track) {
    const at = yield* nowMillis()
    yield* sql`
      INSERT INTO tracks (track_id, title, standing, status, summary, created_at, updated_at)
      VALUES (
        ${track.trackId},
        ${track.title},
        ${track.standing ? 1 : 0},
        ${track.status},
        ${track.summary ?? null},
        ${at},
        ${at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert track')))
  })

  const updateTrackSummary = Effect.fn('storage/store/updateTrackSummary')(function* (
    trackId: TrackId,
    summary: Text,
  ) {
    const at = yield* nowMillis()
    yield* sql`
      UPDATE tracks
      SET summary = ${summary}, updated_at = ${at}
      WHERE track_id = ${trackId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update track summary')))
  })

  const getAssignment = Effect.fn('storage/store/getAssignment')(function* (trackId: TrackId) {
    const rows = yield* sql`SELECT * FROM assignments WHERE track_id = ${trackId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query assignment')),
    )
    const row = yield* decodeAssignmentOpt(rows)
    return Option.map(row, rowToAssignment)
  })

  const listAssignments = Effect.fn('storage/store/listAssignments')(function* () {
    const rows = yield* sql`SELECT * FROM assignments ORDER BY track_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list assignments')),
    )
    const decoded = yield* decodeAssignments(rows)
    return Array.map(decoded, rowToAssignment)
  })

  const findActiveAssignmentBySession = Effect.fn('storage/store/findActiveAssignmentBySession')(function* (
    sessionKey: SessionKey,
  ) {
    const rows = yield* sql`
      SELECT a.*
      FROM assignments a
      JOIN tracks t ON t.track_id = a.track_id
      WHERE a.session_key = ${sessionKey}
        AND t.status != 'retired'
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError('Failed to query active assignment by host session')))
    const row = yield* decodeAssignmentOpt(rows)
    return Option.map(row, rowToAssignment)
  })

  const upsertAssignment = Effect.fn('storage/store/upsertAssignment')(function* (assignment: Assignment) {
    const stateJson = yield* encodeAssignmentState(assignment.state).pipe(
      Effect.mapError(mapStorageError('Failed to encode assignment state')),
    )
    const sessionKey = assignmentSessionKey(assignment.state)
    yield* sql`
      INSERT INTO assignments (track_id, generation, state_json, session_key, updated_at)
      VALUES (${assignment.trackId}, ${assignment.generation}, ${stateJson}, ${sessionKey}, ${assignment.updatedAt})
      ON CONFLICT(track_id) DO UPDATE SET
        generation = excluded.generation,
        state_json = excluded.state_json,
        session_key = excluded.session_key,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(mapStorageError('Failed to upsert assignment')))
  })

  const listDecisions = Effect.fn('storage/store/listDecisions')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM decisions WHERE track_id = ${trackId} ORDER BY at ASC, decision_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list decisions')))
    const decoded = yield* decodeDecisions(rows)
    return Array.map(decoded, rowToDecision)
  })

  const insertDecision = Effect.fn('storage/store/insertDecision')(function* (decision: Decision) {
    yield* sql`
      INSERT INTO decisions (decision_id, track_id, quote, note, heavy, supersedes, at)
      VALUES (
        ${decision.decisionId},
        ${decision.trackId},
        ${decision.quote},
        ${decision.note ?? null},
        ${decision.heavy ? 1 : 0},
        ${decision.supersedes ?? null},
        ${decision.at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert decision')))
  })

  const listPendings = Effect.fn('storage/store/listPendings')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT payload_json FROM pendings WHERE track_id = ${trackId} ORDER BY at ASC, pending_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list pendings')))
    const decoded = yield* decodePendings(rows)
    return Array.map(decoded, row => row.payload_json)
  })

  const getWake = Effect.fn('storage/store/getWake')(function* (wakeId: WakeId) {
    const rows = yield* sql`SELECT * FROM wakes WHERE wake_id = ${wakeId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query wake')),
    )
    const row = yield* decodeWakeOpt(rows)
    if (Option.isNone(row))
      return Option.none<WakeJob>()
    const checked = yield* decodeConsistentWakeRow(row.value)
    return Option.some(checked.wake)
  })

  const listWakesWithNotesByTrack = Effect.fn('storage/store/listWakesWithNotesByTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE track_id = ${trackId} ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list track wakes')))
    const decoded = yield* decodeWakes(rows)
    return yield* Effect.forEach(decoded, decodeConsistentWakeRow)
  })

  const listWakesByTrack = Effect.fn('storage/store/listWakesByTrack')(function* (trackId: TrackId) {
    const withNotes = yield* listWakesWithNotesByTrack(trackId)
    return Array.map(withNotes, entry => entry.wake)
  })

  const insertWake = Effect.fn('storage/store/insertWake')(function* (
    job: WakeJob,
    handoverNotes: ReadonlyArray<Text> = [],
  ) {
    const at = yield* nowMillis()
    const key = stationKey(job.target)
    const trackId = job.target._tag === 'Mate'
      ? job.target.trackId
      : null
    const targetGen = job.target._tag === 'Mate'
      ? job.target.generation
      : job.target.leaseGen
    const targetJson = yield* encodeWakeTarget(job.target).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake target')),
    )
    const causeJson = yield* encodeWakeCause(job.cause).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake cause')),
    )
    const statusJson = yield* encodeWakeStatus(job.status).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake status')),
    )
    const handoverNotesJson = yield* encodeHandoverNotes(handoverNotes).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake handover notes')),
    )
    yield* sql`
      INSERT INTO wakes (
        wake_id,
        station_key,
        track_id,
        target_generation,
        target_json,
        cause_json,
        message,
        urgent,
        status_tag,
        status_json,
        handover_notes_json,
        created_at,
        updated_at
      ) VALUES (
        ${job.wakeId},
        ${key},
        ${trackId},
        ${targetGen},
        ${targetJson},
        ${causeJson},
        ${job.message},
        ${job.urgent ? 1 : 0},
        ${job.status._tag},
        ${statusJson},
        ${handoverNotesJson},
        ${at},
        ${at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert wake job')))
  })

  const claimNextQueuedWake = Effect.fn('storage/store/claimNextQueuedWake')(function* (
    key: StationKey,
    options?: {
      readonly expectedGeneration?: Generation | undefined
      readonly requireActivePiBinding?: {
        readonly trackId: TrackId
        readonly generation: Generation
        readonly sessionFile: Text
      } | undefined
      readonly onCommitted?: ((job: WakeJob) => void) | undefined
    } | undefined,
  ) {
    return yield* withWriteTx(
      Effect.gen(function* () {
        if (options?.requireActivePiBinding !== undefined) {
          const req = options.requireActivePiBinding
          const assignmentOpt = yield* getAssignment(req.trackId)
          if (
            Option.isNone(assignmentOpt)
            || assignmentOpt.value.state._tag === 'Unbound'
            || assignmentOpt.value.generation !== req.generation
          ) {
            return Option.none<WakeJob>()
          }
          const piSessionOpt = extractPiSessionFile(assignmentOpt.value)
          if (Option.isNone(piSessionOpt) || req.sessionFile !== piSessionOpt.value)
            return Option.none<WakeJob>()
        }

        const rows = yield* sql`
          SELECT *
          FROM wakes
          WHERE station_key = ${key}
            AND status_tag = 'Queued'
          ORDER BY created_at ASC, wake_id ASC
          LIMIT 1
        `.pipe(Effect.mapError(mapStorageError('Failed to find queued wake')))
        const candidate = yield* decodeWakeOpt(rows)
        if (Option.isNone(candidate))
          return Option.none<WakeJob>()

        const row = candidate.value
        const checked = yield* decodeConsistentWakeRow(row)
        if (options?.expectedGeneration !== undefined && row.target_generation !== options.expectedGeneration)
          return Option.none<WakeJob>()

        const claimedAt = yield* nowMillis()
        const sendingStatus: WakeStatus = { _tag: 'Sending', claimedAt }
        const statusJson = yield* encodeWakeStatus(sendingStatus).pipe(
          Effect.mapError(mapStorageError('Failed to encode Sending wake status')),
        )
        const updated = yield* sql`
          UPDATE wakes
          SET status_tag = 'Sending', status_json = ${statusJson}, updated_at = ${claimedAt}
          WHERE wake_id = ${row.wake_id} AND status_tag = 'Queued'
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to atomically claim wake')))

        if (updated.length === 0)
          return Option.none<WakeJob>()

        const claimedJob: WakeJob = {
          ...checked.wake,
          status: sendingStatus,
        }
        yield* invalidate(['wakes'])
        if (options?.onCommitted !== undefined) {
          const onCommitted = options.onCommitted
          yield* afterCommit(Effect.sync(() => onCommitted(claimedJob)))
        }
        return Option.some<WakeJob>(claimedJob)
      }),
    )
  })

  const transitionWakeStatus = Effect.fn('storage/store/transitionWakeStatus')(function* (
    wakeId: WakeId,
    expectedTag: WakeStatus['_tag'],
    nextStatus: WakeStatus,
    expectedGeneration?: Generation | undefined,
  ) {
    const at = yield* nowMillis()
    const statusJson = yield* encodeWakeStatus(nextStatus).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake status')),
    )
    const updated = expectedGeneration !== undefined
      ? yield* sql`
          UPDATE wakes
          SET status_tag = ${nextStatus._tag}, status_json = ${statusJson}, updated_at = ${at}
          WHERE wake_id = ${wakeId}
            AND status_tag = ${expectedTag}
            AND target_generation = ${expectedGeneration}
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to transition wake status')))
      : yield* sql`
          UPDATE wakes
          SET status_tag = ${nextStatus._tag}, status_json = ${statusJson}, updated_at = ${at}
          WHERE wake_id = ${wakeId} AND status_tag = ${expectedTag}
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to transition wake status')))
    return updated.length > 0
  })

  const markSendingWakeIdsUnknown = Effect.fn('storage/store/markSendingWakeIdsUnknown')(function* (
    wakeIds: ReadonlyArray<WakeId>,
    reason: Text,
    expectedGeneration?: Generation | undefined,
  ) {
    if (wakeIds.length === 0)
      return 0
    return yield* withWriteTx(
      Effect.gen(function* () {
        const nextStatus: WakeStatus = { _tag: 'UnknownCheck', reason }
        let count = 0
        for (const wakeId of wakeIds) {
          const changed = yield* transitionWakeStatus(wakeId, 'Sending', nextStatus, expectedGeneration)
          if (changed)
            count += 1
        }
        if (count > 0)
          yield* invalidate(['wakes'])
        return count
      }),
    )
  })

  const recoverSendingWakes = Effect.fn('storage/store/recoverSendingWakes')(function* (reason: Text) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE status_tag = 'Sending' ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to scan Sending wakes for recovery')))
    const sending = yield* decodeWakes(rows)
    return yield* markSendingWakeIdsUnknown(Array.map(sending, r => r.wake_id), reason)
  })

  const deleteWake = Effect.fn('storage/store/deleteWake')(function* (wakeId: WakeId) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE wake_id = ${wakeId}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to delete wake')))
    return deleted.length > 0
  })

  const deleteWakesByTrackAndGen = Effect.fn('storage/store/deleteWakesByTrackAndGen')(function* (
    trackId: TrackId,
    generation: Generation,
  ) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE track_id = ${trackId} AND target_generation = ${generation}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to clear obsolete generation wakes')))
    return deleted.length
  })

  const insertNoticeIdempotent = Effect.fn('storage/store/insertNoticeIdempotent')(function* (
    notice: Notice,
  ) {
    const rows = yield* sql`SELECT * FROM notices WHERE notice_id = ${notice.noticeId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query existing notice')),
    )
    const existing = yield* decodeNoticeOpt(rows)
    if (Option.isSome(existing)) {
      return {
        notice: rowToNotice(existing.value),
        duplicate: true,
      } as const
    }

    const at = yield* nowMillis()
    yield* sql`
      INSERT INTO notices (notice_id, workspace_id, track_id, kind, summary, evidence, acked_at, created_at)
      VALUES (
        ${notice.noticeId},
        ${notice.workspace},
        ${notice.trackId ?? null},
        ${notice.kind},
        ${notice.summary},
        ${notice.evidence},
        NULL,
        ${at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert notice')))
    return { notice, duplicate: false } as const
  })

  const listNotices = Effect.fn('storage/store/listNotices')(function* () {
    const rows = yield* sql`
      SELECT * FROM notices WHERE acked_at IS NULL ORDER BY created_at ASC, notice_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list notices')))
    const decoded = yield* decodeNotices(rows)
    return Array.map(decoded, rowToNotice)
  })

  const countOperations = Effect.fn('storage/store/countOperations')(function* () {
    const rows = yield* sql`SELECT COUNT(*) AS count FROM operations`.pipe(
      Effect.mapError(mapStorageError('Failed to count operations')),
    )
    const row = yield* decodeCount(rows)
    return row.count
  })

  return {
    workspaceId,
    dbPath,
    sql,
    nowMillis,
    withWriteTx,
    withReadSnapshot,
    afterCommit,
    invalidate,
    getRevision,
    getActiveLease,
    appendAudit,
    lookupOperation,
    runIdempotent,
    getTrack,
    listTracks,
    insertTrack,
    updateTrackSummary,
    getAssignment,
    listAssignments,
    findActiveAssignmentBySession,
    upsertAssignment,
    listDecisions,
    insertDecision,
    listPendings,
    getWake,
    listWakesWithNotesByTrack,
    listWakesByTrack,
    insertWake,
    claimNextQueuedWake,
    markSendingWakeIdsUnknown,
    recoverSendingWakes,
    deleteWake,
    deleteWakesByTrackAndGen,
    insertNoticeIdempotent,
    listNotices,
    countOperations,
  } as const
})

export type WorkspaceStore = Effect.Success<ReturnType<typeof openWorkspaceStore>>
