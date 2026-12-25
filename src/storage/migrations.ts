import { SqliteMigrator } from '@effect/sql-sqlite-node'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export const anchorMigrationsLoader = SqliteMigrator.fromRecord({
  '0001_init': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`
      CREATE TABLE mates (
        mate_id TEXT PRIMARY KEY,
        mandate TEXT NOT NULL,
        standing INTEGER NOT NULL CHECK (standing IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('active', 'ended')),
        continuity_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE tracks (
        track_id TEXT PRIMARY KEY,
        mate_id TEXT NOT NULL REFERENCES mates(mate_id),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
        summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `
    yield* sql`
      CREATE UNIQUE INDEX idx_tracks_one_active_per_mate
      ON tracks(mate_id)
      WHERE status = 'active'
    `
    yield* sql`CREATE INDEX idx_tracks_mate ON tracks(mate_id, created_at)`

    yield* sql`
      CREATE TABLE assignments (
        mate_id TEXT PRIMARY KEY REFERENCES mates(mate_id),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        state_json TEXT NOT NULL,
        session_key TEXT,
        updated_at INTEGER NOT NULL
      )
    `
    yield* sql`CREATE INDEX idx_assignments_session_key ON assignments(session_key)`

    yield* sql`
      CREATE TABLE decisions (
        decision_id TEXT PRIMARY KEY,
        track_id TEXT REFERENCES tracks(track_id),
        mate_id TEXT REFERENCES mates(mate_id),
        quote TEXT NOT NULL,
        note TEXT,
        heavy INTEGER NOT NULL CHECK (heavy IN (0, 1)),
        supersedes TEXT REFERENCES decisions(decision_id),
        at INTEGER NOT NULL,
        UNIQUE (track_id, decision_id),
        FOREIGN KEY (track_id, supersedes) REFERENCES decisions(track_id, decision_id)
      )
    `
    yield* sql`CREATE INDEX idx_decisions_track ON decisions(track_id, at)`
    yield* sql`CREATE INDEX idx_decisions_mate ON decisions(mate_id, at)`

    yield* sql`
      CREATE TABLE audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        verb TEXT NOT NULL,
        mate_id TEXT,
        track_id TEXT,
        caller_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `
    yield* sql`CREATE INDEX idx_audit_mate_seq ON audit(mate_id, seq)`
    yield* sql`CREATE INDEX idx_audit_track_seq ON audit(track_id, seq)`

    yield* sql`
      CREATE TRIGGER audit_no_update
      BEFORE UPDATE ON audit
      BEGIN
        SELECT RAISE(ABORT, 'audit table is immutable');
      END
    `
    yield* sql`
      CREATE TRIGGER audit_no_delete
      BEFORE DELETE ON audit
      BEGIN
        SELECT RAISE(ABORT, 'audit table is immutable');
      END
    `

    yield* sql`
      CREATE TABLE leases (
        slot TEXT PRIMARY KEY CHECK (slot = 'firstmate'),
        lease_gen INTEGER NOT NULL CHECK (lease_gen >= 1),
        holder_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE wakes (
        wake_id TEXT PRIMARY KEY,
        station_key TEXT NOT NULL,
        mate_id TEXT REFERENCES mates(mate_id),
        track_id TEXT REFERENCES tracks(track_id),
        target_generation INTEGER NOT NULL CHECK (target_generation >= 1),
        target_json TEXT NOT NULL,
        cause_json TEXT NOT NULL,
        message TEXT NOT NULL,
        urgent INTEGER NOT NULL CHECK (urgent IN (0, 1)),
        status_tag TEXT NOT NULL CHECK (status_tag IN ('Queued', 'Sending', 'UnknownCheck', 'NeedsRelay')),
        status_json TEXT NOT NULL,
        handover_notes_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `
    yield* sql`CREATE INDEX idx_wakes_station_status ON wakes(station_key, status_tag, created_at)`
    yield* sql`CREATE INDEX idx_wakes_mate ON wakes(mate_id)`

    yield* sql`
      CREATE TABLE notices (
        notice_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        track_id TEXT,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        evidence TEXT NOT NULL,
        acked_at INTEGER,
        created_at INTEGER NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE operations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        verb TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `
  }),
  '0002_ask_coord': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`
      CREATE TABLE asks (
        ask_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK (version >= 1),
        asker_station_tag TEXT NOT NULL CHECK (asker_station_tag IN ('Firstmate', 'Mate')),
        asker_mate_id TEXT REFERENCES mates(mate_id),
        track_id TEXT REFERENCES tracks(track_id),
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('Open', 'Answered', 'Cancelled')),
        reply_json TEXT,
        cancel_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (asker_station_tag = 'Firstmate' AND asker_mate_id IS NULL)
          OR (asker_station_tag = 'Mate' AND asker_mate_id IS NOT NULL)
        ),
        CHECK (
          (status = 'Open' AND reply_json IS NULL AND cancel_json IS NULL)
          OR (status = 'Answered' AND reply_json IS NOT NULL AND cancel_json IS NULL)
          OR (status = 'Cancelled' AND reply_json IS NULL AND cancel_json IS NOT NULL)
        )
      )
    `
    yield* sql`CREATE INDEX idx_asks_status ON asks(status, created_at)`
    yield* sql`CREATE INDEX idx_asks_mate ON asks(asker_mate_id, status)`
    yield* sql`CREATE INDEX idx_asks_track ON asks(track_id, status)`

    yield* sql`
      CREATE TABLE followups (
        followup_id TEXT PRIMARY KEY,
        ask_id TEXT NOT NULL REFERENCES asks(ask_id),
        owner_station_tag TEXT NOT NULL CHECK (owner_station_tag IN ('Firstmate', 'Mate')),
        owner_mate_id TEXT REFERENCES mates(mate_id),
        track_id TEXT REFERENCES tracks(track_id),
        summary TEXT NOT NULL,
        reply_quote TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unclaimed', 'in_progress', 'resolved')),
        disposition TEXT,
        linked_coord_id TEXT,
        linked_deliver_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (owner_station_tag = 'Firstmate' AND owner_mate_id IS NULL)
          OR (owner_station_tag = 'Mate' AND owner_mate_id IS NOT NULL)
        )
      )
    `
    yield* sql`CREATE INDEX idx_followups_status ON followups(status, created_at)`
    yield* sql`CREATE INDEX idx_followups_owner ON followups(owner_mate_id, status)`
    yield* sql`CREATE INDEX idx_followups_track ON followups(track_id, status)`
    yield* sql`CREATE INDEX idx_followups_ask ON followups(ask_id)`

    yield* sql`
      CREATE TABLE coordinations (
        coord_id TEXT PRIMARY KEY,
        requester_mate_id TEXT NOT NULL REFERENCES mates(mate_id),
        track_id TEXT REFERENCES tracks(track_id),
        summary TEXT NOT NULL,
        related_ask_id TEXT REFERENCES asks(ask_id),
        status TEXT NOT NULL CHECK (status IN ('Open', 'Responded', 'Cancelled')),
        response TEXT,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (status = 'Open' AND response IS NULL AND cancel_reason IS NULL)
          OR (status = 'Responded' AND response IS NOT NULL AND cancel_reason IS NULL)
          OR (status = 'Cancelled' AND response IS NULL AND cancel_reason IS NOT NULL)
        )
      )
    `
    yield* sql`CREATE INDEX idx_coords_status ON coordinations(status, created_at)`
    yield* sql`CREATE INDEX idx_coords_mate ON coordinations(requester_mate_id, status)`
    yield* sql`CREATE INDEX idx_coords_track ON coordinations(track_id, status)`
  }),
  '0003_delivers': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`
      CREATE TABLE delivers (
        deliver_id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL REFERENCES tracks(track_id),
        mate_id TEXT NOT NULL REFERENCES mates(mate_id),
        recipient TEXT NOT NULL CHECK (recipient IN ('user', 'firstmate')),
        body TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        assumptions_json TEXT NOT NULL,
        rework_of TEXT REFERENCES delivers(deliver_id),
        progression_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('Open', 'Accepted', 'Rejected', 'Cancelled')),
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (track_id, deliver_id),
        FOREIGN KEY (track_id, rework_of) REFERENCES delivers(track_id, deliver_id)
      )
    `
    yield* sql`
      CREATE UNIQUE INDEX idx_delivers_one_active_rework
      ON delivers(rework_of)
      WHERE rework_of IS NOT NULL AND status != 'Cancelled'
    `
    yield* sql`CREATE INDEX idx_delivers_track ON delivers(track_id, created_at)`
    yield* sql`CREATE INDEX idx_delivers_mate ON delivers(mate_id, status)`
  }),
  '0004_lease_session_file': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE leases ADD COLUMN session_file TEXT`
  }),
  '0005_wake_authority': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE wakes
      ADD COLUMN authority TEXT NOT NULL DEFAULT 'context-only'
      CHECK (authority IN ('context-only', 'has-user-quote'))
    `
  }),
})
