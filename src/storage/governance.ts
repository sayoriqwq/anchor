import type { StorageBase } from './internal'
import type { SessionKey } from '@/core/keys'
import type {
  Assignment,
  AssignmentState,
  Decision,
  Notice,
  Text,
  Track,
  TrackId,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { hostSessionKey } from '@/core/keys'
import {
  AssignmentState as AssignmentStateSchema,
  DecisionId,
  Generation as GenerationSchema,
  Id,
  Nat,
  Pending as PendingSchema,
  Text as TextSchema,
  TrackId as TrackIdSchema,
  TrackStatus,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'
import { decodeOneOptionStrict, decodeRowsStrict, mapStorageError } from './internal'

const AssignmentStateJson = Schema.fromJsonString(AssignmentStateSchema)
const PendingJson = Schema.fromJsonString(PendingSchema)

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

export function makeGovernanceAccess(base: StorageBase) {
  const { sql, nowMillis } = base
  const encodeAssignmentState = Schema.encodeEffect(AssignmentStateJson)
  const decodeTrackOpt = decodeOneOptionStrict(TrackRow, 'Failed to decode track row')
  const decodeTracks = decodeRowsStrict(TrackRow, 'Failed to decode track rows')
  const decodeAssignmentOpt = decodeOneOptionStrict(AssignmentRow, 'Failed to decode assignment row')
  const decodeAssignments = decodeRowsStrict(AssignmentRow, 'Failed to decode assignment rows')
  const decodeDecisions = decodeRowsStrict(DecisionRow, 'Failed to decode decision rows')
  const decodePendings = decodeRowsStrict(PendingRow, 'Failed to decode pending rows')
  const decodeNoticeOpt = decodeOneOptionStrict(NoticeRow, 'Failed to decode notice row')
  const decodeNotices = decodeRowsStrict(NoticeRow, 'Failed to decode notice rows')

  const getTrack = Effect.fn('storage/governance/getTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`SELECT * FROM tracks WHERE track_id = ${trackId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query track')),
    )
    const row = yield* decodeTrackOpt(rows)
    return Option.map(row, rowToTrack)
  })

  const listTracks = Effect.fn('storage/governance/listTracks')(function* () {
    const rows = yield* sql`SELECT * FROM tracks ORDER BY created_at ASC, track_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list tracks')),
    )
    const decoded = yield* decodeTracks(rows)
    return Array.map(decoded, rowToTrack)
  })

  const insertTrack = Effect.fn('storage/governance/insertTrack')(function* (track: Track) {
    const at = yield* nowMillis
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

  const updateTrackSummary = Effect.fn('storage/governance/updateTrackSummary')(function* (
    trackId: TrackId,
    summary: Text,
  ) {
    const at = yield* nowMillis
    yield* sql`
      UPDATE tracks
      SET summary = ${summary}, updated_at = ${at}
      WHERE track_id = ${trackId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update track summary')))
  })

  const getAssignment = Effect.fn('storage/governance/getAssignment')(function* (trackId: TrackId) {
    const rows = yield* sql`SELECT * FROM assignments WHERE track_id = ${trackId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query assignment')),
    )
    const row = yield* decodeAssignmentOpt(rows)
    return Option.map(row, rowToAssignment)
  })

  const listAssignments = Effect.fn('storage/governance/listAssignments')(function* () {
    const rows = yield* sql`SELECT * FROM assignments ORDER BY track_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list assignments')),
    )
    const decoded = yield* decodeAssignments(rows)
    return Array.map(decoded, rowToAssignment)
  })

  const findActiveAssignmentBySession = Effect.fn('storage/governance/findActiveAssignmentBySession')(function* (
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

  const upsertAssignment = Effect.fn('storage/governance/upsertAssignment')(function* (assignment: Assignment) {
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

  const listDecisions = Effect.fn('storage/governance/listDecisions')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM decisions WHERE track_id = ${trackId} ORDER BY at ASC, decision_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list decisions')))
    const decoded = yield* decodeDecisions(rows)
    return Array.map(decoded, rowToDecision)
  })

  const insertDecision = Effect.fn('storage/governance/insertDecision')(function* (decision: Decision) {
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

  const listPendings = Effect.fn('storage/governance/listPendings')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT payload_json FROM pendings WHERE track_id = ${trackId} ORDER BY at ASC, pending_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list pendings')))
    const decoded = yield* decodePendings(rows)
    return Array.map(decoded, row => row.payload_json)
  })

  const insertNoticeIdempotent = Effect.fn('storage/governance/insertNoticeIdempotent')(function* (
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

    const at = yield* nowMillis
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

  const listNotices = Effect.fn('storage/governance/listNotices')(function* () {
    const rows = yield* sql`
      SELECT * FROM notices WHERE acked_at IS NULL ORDER BY created_at ASC, notice_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list notices')))
    const decoded = yield* decodeNotices(rows)
    return Array.map(decoded, rowToNotice)
  })

  return {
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
    insertNoticeIdempotent,
    listNotices,
  } as const
}
