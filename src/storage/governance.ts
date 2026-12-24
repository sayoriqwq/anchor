import type { StorageBase } from './internal'
import type { SessionKey } from '@/core/keys'
import type {
  Assignment,
  AssignmentState,
  Decision,
  HostBinding,
  Mate,
  MateId,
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
  MateContinuity as MateContinuitySchema,
  MateId as MateIdSchema,
  MateStatus,
  Nat,
  Text as TextSchema,
  TrackId as TrackIdSchema,
  TrackStatus,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'
import { decodeOneOptionStrict, decodeRowsStrict, mapStorageError } from './internal'

const AssignmentStateJson = Schema.fromJsonString(AssignmentStateSchema)
const MateContinuityJson = Schema.fromJsonString(MateContinuitySchema)

const MateRow = Schema.Struct({
  mate_id: MateIdSchema,
  mandate: TextSchema,
  standing: Schema.Literals([0, 1]),
  status: MateStatus,
  continuity_json: Schema.NullOr(MateContinuityJson),
  created_at: Nat,
  updated_at: Nat,
})

const TrackRow = Schema.Struct({
  track_id: TrackIdSchema,
  mate_id: MateIdSchema,
  title: TextSchema,
  status: TrackStatus,
  summary: Schema.NullOr(TextSchema),
  created_at: Nat,
  updated_at: Nat,
})

const AssignmentRow = Schema.Struct({
  mate_id: MateIdSchema,
  generation: GenerationSchema,
  state_json: AssignmentStateJson,
  session_key: Schema.NullOr(Schema.String),
  updated_at: Nat,
})

const DecisionRow = Schema.Struct({
  decision_id: DecisionId,
  track_id: Schema.NullOr(TrackIdSchema),
  mate_id: Schema.NullOr(MateIdSchema),
  quote: TextSchema,
  note: Schema.NullOr(TextSchema),
  heavy: Schema.Literals([0, 1]),
  supersedes: Schema.NullOr(DecisionId),
  at: Nat,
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

function rowToMate(row: typeof MateRow.Type): Mate {
  return row.continuity_json === null
    ? {
        mateId: row.mate_id,
        mandate: row.mandate,
        standing: row.standing === 1,
        status: row.status,
      }
    : {
        mateId: row.mate_id,
        mandate: row.mandate,
        standing: row.standing === 1,
        status: row.status,
        continuity: row.continuity_json,
      }
}

function rowToTrack(row: typeof TrackRow.Type): Track {
  return row.summary === null
    ? {
        trackId: row.track_id,
        mateId: row.mate_id,
        title: row.title,
        status: row.status,
      }
    : {
        trackId: row.track_id,
        mateId: row.mate_id,
        title: row.title,
        status: row.status,
        summary: row.summary,
      }
}

function rowToAssignment(row: typeof AssignmentRow.Type): Assignment {
  return {
    mateId: row.mate_id,
    generation: row.generation,
    state: row.state_json,
    updatedAt: row.updated_at,
  }
}

function rowToDecision(row: typeof DecisionRow.Type): Decision {
  return {
    decisionId: row.decision_id,
    quote: row.quote,
    heavy: row.heavy === 1,
    at: row.at,
    ...(row.track_id !== null
      ? { trackId: row.track_id }
      : {}),
    ...(row.mate_id !== null
      ? { mateId: row.mate_id }
      : {}),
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
  const encodeContinuity = Schema.encodeEffect(MateContinuityJson)
  const decodeMateOpt = decodeOneOptionStrict(MateRow, 'Failed to decode mate row')
  const decodeMates = decodeRowsStrict(MateRow, 'Failed to decode mate rows')
  const decodeTrackOpt = decodeOneOptionStrict(TrackRow, 'Failed to decode track row')
  const decodeTracks = decodeRowsStrict(TrackRow, 'Failed to decode track rows')
  const decodeAssignmentOpt = decodeOneOptionStrict(AssignmentRow, 'Failed to decode assignment row')
  const decodeAssignments = decodeRowsStrict(AssignmentRow, 'Failed to decode assignment rows')
  const decodeDecisionOpt = decodeOneOptionStrict(DecisionRow, 'Failed to decode decision row')
  const decodeDecisions = decodeRowsStrict(DecisionRow, 'Failed to decode decision rows')
  const decodeNoticeOpt = decodeOneOptionStrict(NoticeRow, 'Failed to decode notice row')
  const decodeNotices = decodeRowsStrict(NoticeRow, 'Failed to decode notice rows')

  const getMate = Effect.fn('storage/governance/getMate')(function* (mateId: MateId) {
    const rows = yield* sql`SELECT * FROM mates WHERE mate_id = ${mateId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query mate')),
    )
    const row = yield* decodeMateOpt(rows)
    return Option.map(row, rowToMate)
  })

  const listMates = Effect.fn('storage/governance/listMates')(function* () {
    const rows = yield* sql`SELECT * FROM mates ORDER BY created_at ASC, mate_id ASC`.pipe(
      Effect.mapError(mapStorageError('Failed to list mates')),
    )
    const decoded = yield* decodeMates(rows)
    return Array.map(decoded, rowToMate)
  })

  const insertMate = Effect.fn('storage/governance/insertMate')(function* (mate: Mate) {
    const at = yield* nowMillis
    const continuityJson = mate.continuity !== undefined
      ? yield* encodeContinuity(mate.continuity).pipe(
        Effect.mapError(mapStorageError('Failed to encode mate continuity')),
      )
      : null
    yield* sql`
      INSERT INTO mates (mate_id, mandate, standing, status, continuity_json, created_at, updated_at)
      VALUES (
        ${mate.mateId},
        ${mate.mandate},
        ${mate.standing ? 1 : 0},
        ${mate.status},
        ${continuityJson},
        ${at},
        ${at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert mate')))
  })

  const updateMate = Effect.fn('storage/governance/updateMate')(function* (mate: Mate) {
    const at = yield* nowMillis
    const continuityJson = mate.continuity !== undefined
      ? yield* encodeContinuity(mate.continuity).pipe(
        Effect.mapError(mapStorageError('Failed to encode mate continuity')),
      )
      : null
    yield* sql`
      UPDATE mates
      SET mandate = ${mate.mandate},
          standing = ${mate.standing ? 1 : 0},
          status = ${mate.status},
          continuity_json = ${continuityJson},
          updated_at = ${at}
      WHERE mate_id = ${mate.mateId}
    `.pipe(Effect.mapError(mapStorageError('Failed to update mate')))
  })

  const getTrack = Effect.fn('storage/governance/getTrack')(function* (trackId: TrackId) {
    const rows = yield* sql`SELECT * FROM tracks WHERE track_id = ${trackId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query track')),
    )
    const row = yield* decodeTrackOpt(rows)
    return Option.map(row, rowToTrack)
  })

  const getActiveTrackByMate = Effect.fn('storage/governance/getActiveTrackByMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM tracks WHERE mate_id = ${mateId} AND status = 'active' LIMIT 1
    `.pipe(Effect.mapError(mapStorageError('Failed to query active track for mate')))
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

  const listTracksByMate = Effect.fn('storage/governance/listTracksByMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM tracks WHERE mate_id = ${mateId} ORDER BY created_at ASC, track_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list mate tracks')))
    const decoded = yield* decodeTracks(rows)
    return Array.map(decoded, rowToTrack)
  })

  const insertTrack = Effect.fn('storage/governance/insertTrack')(function* (track: Track) {
    const at = yield* nowMillis
    yield* sql`
      INSERT INTO tracks (track_id, mate_id, title, status, summary, created_at, updated_at)
      VALUES (
        ${track.trackId},
        ${track.mateId},
        ${track.title},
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

  const retireTrackRow = Effect.fn('storage/governance/retireTrackRow')(function* (trackId: TrackId) {
    const at = yield* nowMillis
    yield* sql`
      UPDATE tracks
      SET status = 'retired', updated_at = ${at}
      WHERE track_id = ${trackId}
    `.pipe(Effect.mapError(mapStorageError('Failed to retire track')))
  })

  const getAssignment = Effect.fn('storage/governance/getAssignment')(function* (mateId: MateId) {
    const rows = yield* sql`SELECT * FROM assignments WHERE mate_id = ${mateId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query assignment')),
    )
    const row = yield* decodeAssignmentOpt(rows)
    return Option.map(row, rowToAssignment)
  })

  const listAssignments = Effect.fn('storage/governance/listAssignments')(function* () {
    const rows = yield* sql`SELECT * FROM assignments ORDER BY mate_id ASC`.pipe(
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
      JOIN mates m ON m.mate_id = a.mate_id
      WHERE a.session_key = ${sessionKey}
        AND m.status = 'active'
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError('Failed to query active assignment by host session')))
    const row = yield* decodeAssignmentOpt(rows)
    return Option.map(row, rowToAssignment)
  })

  const findActiveAssignmentConflict = Effect.fn('storage/governance/findActiveAssignmentConflict')(function* (
    binding: HostBinding,
  ) {
    const direct = yield* findActiveAssignmentBySession(hostSessionKey(binding))
    if (Option.isSome(direct) || binding._tag !== 'AgyCli')
      return direct
    const rows = yield* sql`
      SELECT a.*
      FROM assignments a
      JOIN mates m ON m.mate_id = a.mate_id
      WHERE m.status = 'active'
    `.pipe(Effect.mapError(mapStorageError('Failed to scan active assignments for AgyCli tab conflict')))
    const decoded = yield* decodeAssignments(rows)
    for (const row of decoded) {
      const assign = rowToAssignment(row)
      const activeBinding = assign.state._tag === 'Managed'
        ? assign.state.handle.binding
        : assign.state._tag === 'Companion'
          ? assign.state.binding
          : undefined
      if (activeBinding === undefined || activeBinding._tag !== 'AgyCli')
        continue
      if (
        activeBinding.herdrTabId === binding.herdrTabId
        || (binding.conversationId !== undefined && activeBinding.conversationId === binding.conversationId)
      ) {
        return Option.some(assign)
      }
    }
    return Option.none<Assignment>()
  })

  const upsertAssignment = Effect.fn('storage/governance/upsertAssignment')(function* (assignment: Assignment) {
    const stateJson = yield* encodeAssignmentState(assignment.state).pipe(
      Effect.mapError(mapStorageError('Failed to encode assignment state')),
    )
    const sessionKey = assignmentSessionKey(assignment.state)
    yield* sql`
      INSERT INTO assignments (mate_id, generation, state_json, session_key, updated_at)
      VALUES (${assignment.mateId}, ${assignment.generation}, ${stateJson}, ${sessionKey}, ${assignment.updatedAt})
      ON CONFLICT(mate_id) DO UPDATE SET
        generation = excluded.generation,
        state_json = excluded.state_json,
        session_key = excluded.session_key,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(mapStorageError('Failed to upsert assignment')))
  })

  const getDecision = Effect.fn('storage/governance/getDecision')(function* (decisionId: DecisionId) {
    const rows = yield* sql`SELECT * FROM decisions WHERE decision_id = ${decisionId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query decision')),
    )
    const row = yield* decodeDecisionOpt(rows)
    return Option.map(row, rowToDecision)
  })

  const listDecisions = Effect.fn('storage/governance/listDecisions')(function* (filter?: {
    readonly trackId?: TrackId | undefined
    readonly mateId?: MateId | undefined
  } | undefined) {
    const rows = filter?.trackId !== undefined
      ? yield* sql`
          SELECT * FROM decisions WHERE track_id = ${filter.trackId} ORDER BY at ASC, decision_id ASC
        `.pipe(Effect.mapError(mapStorageError('Failed to list track decisions')))
      : filter?.mateId !== undefined
        ? yield* sql`
            SELECT * FROM decisions WHERE mate_id = ${filter.mateId} ORDER BY at ASC, decision_id ASC
          `.pipe(Effect.mapError(mapStorageError('Failed to list mate decisions')))
        : yield* sql`
            SELECT * FROM decisions ORDER BY at ASC, decision_id ASC
          `.pipe(Effect.mapError(mapStorageError('Failed to list workspace decisions')))
    const decoded = yield* decodeDecisions(rows)
    return Array.map(decoded, rowToDecision)
  })

  const listDecisionsForContext = Effect.fn('storage/governance/listDecisionsForContext')(function* (
    mateId: MateId,
    trackId?: TrackId | undefined,
  ) {
    const rows = trackId !== undefined
      ? yield* sql`
          SELECT * FROM decisions
          WHERE track_id = ${trackId}
             OR (track_id IS NULL AND mate_id = ${mateId})
             OR (track_id IS NULL AND mate_id IS NULL)
          ORDER BY at ASC, decision_id ASC
        `.pipe(Effect.mapError(mapStorageError('Failed to list context decisions')))
      : yield* sql`
          SELECT * FROM decisions
          WHERE (track_id IS NULL AND mate_id = ${mateId})
             OR (track_id IS NULL AND mate_id IS NULL)
          ORDER BY at ASC, decision_id ASC
        `.pipe(Effect.mapError(mapStorageError('Failed to list context decisions')))
    const decoded = yield* decodeDecisions(rows)
    return Array.map(decoded, rowToDecision)
  })

  const insertDecision = Effect.fn('storage/governance/insertDecision')(function* (decision: Decision) {
    yield* sql`
      INSERT INTO decisions (decision_id, track_id, mate_id, quote, note, heavy, supersedes, at)
      VALUES (
        ${decision.decisionId},
        ${decision.trackId ?? null},
        ${decision.mateId ?? null},
        ${decision.quote},
        ${decision.note ?? null},
        ${decision.heavy ? 1 : 0},
        ${decision.supersedes ?? null},
        ${decision.at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert decision')))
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

  const getNoticeRow = Effect.fn('storage/governance/getNoticeRow')(function* (noticeId: Id) {
    const rows = yield* sql`SELECT * FROM notices WHERE notice_id = ${noticeId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query notice')),
    )
    return yield* decodeNoticeOpt(rows)
  })

  const ackNotice = Effect.fn('storage/governance/ackNotice')(function* (noticeId: Id) {
    const at = yield* nowMillis
    const updated = yield* sql`
      UPDATE notices
      SET acked_at = ${at}
      WHERE notice_id = ${noticeId} AND acked_at IS NULL
      RETURNING notice_id
    `.pipe(Effect.mapError(mapStorageError('Failed to acknowledge notice')))
    return updated.length > 0
  })

  return {
    getMate,
    listMates,
    insertMate,
    updateMate,
    getTrack,
    getActiveTrackByMate,
    listTracks,
    listTracksByMate,
    insertTrack,
    updateTrackSummary,
    retireTrackRow,
    getAssignment,
    listAssignments,
    findActiveAssignmentBySession,
    findActiveAssignmentConflict,
    upsertAssignment,
    getDecision,
    listDecisions,
    listDecisionsForContext,
    insertDecision,
    insertNoticeIdempotent,
    listNotices,
    getNoticeRow,
    ackNotice,
  } as const
}
