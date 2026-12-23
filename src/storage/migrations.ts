import { SqliteMigrator } from '@effect/sql-sqlite-node'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export const anchorMigrationsLoader = SqliteMigrator.fromRecord({
  '0001_init': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`
      CREATE TABLE tracks (
        track_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        standing INTEGER NOT NULL CHECK (standing IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'retired')),
        summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE assignments (
        track_id TEXT PRIMARY KEY REFERENCES tracks(track_id),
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
        track_id TEXT NOT NULL REFERENCES tracks(track_id),
        quote TEXT NOT NULL,
        note TEXT,
        heavy INTEGER NOT NULL CHECK (heavy IN (0, 1)),
        supersedes TEXT,
        at INTEGER NOT NULL,
        UNIQUE (track_id, decision_id),
        FOREIGN KEY (track_id, supersedes) REFERENCES decisions(track_id, decision_id)
      )
    `
    yield* sql`CREATE INDEX idx_decisions_track ON decisions(track_id, at)`

    yield* sql`
      CREATE TABLE pendings (
        pending_id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL REFERENCES tracks(track_id),
        kind TEXT NOT NULL CHECK (kind IN ('Ask', 'Deliver')),
        target TEXT NOT NULL CHECK (target IN ('user', 'firstmate')),
        rework_of TEXT REFERENCES pendings(pending_id),
        payload_json TEXT NOT NULL,
        state_tag TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `
    yield* sql`CREATE INDEX idx_pendings_track ON pendings(track_id, at)`

    yield* sql`
      CREATE TABLE drifts (
        drift_id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL REFERENCES tracks(track_id),
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'verified', 'recurred', 'retired')),
        at INTEGER NOT NULL
      )
    `

    yield* sql`
      CREATE TABLE audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        verb TEXT NOT NULL,
        track_id TEXT,
        caller_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        at INTEGER NOT NULL
      )
    `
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
        track_id TEXT,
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
    yield* sql`CREATE INDEX idx_wakes_track ON wakes(track_id)`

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
})
