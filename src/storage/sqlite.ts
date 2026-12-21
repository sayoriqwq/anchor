// North@3581870 projects/anchor/logbook.md#places. Both databases must stay file-backed in rollback journal mode.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import * as S from 'effect/Schema'
import { Audit, Receipt, ledger, local, tables, type Row, type Store, type Table } from '../core/model.js'
import { fault, requireThat as check, type TrackId } from '../wire/schema.js'

type JsonCodec<A> = { readonly decode: (raw: string) => A; readonly encode: (value: A) => string }
function makeJsonCodec<A, I>(schema: S.Codec<A, I>): JsonCodec<A> {
  const wire = S.fromJsonString(schema)
  return {
    decode: S.decodeUnknownSync(wire, { onExcessProperty: 'error' }),
    encode: S.encodeSync(wire, { onExcessProperty: 'error' }),
  }
}
const tableCodecs: { readonly [K in Table]: JsonCodec<Row<K>> } = {
  tracks: makeJsonCodec(tables.tracks), assignments: makeJsonCodec(tables.assignments),
  progress: makeJsonCodec(tables.progress), pendings: makeJsonCodec(tables.pendings),
  submissions: makeJsonCodec(tables.submissions), decisions: makeJsonCodec(tables.decisions),
  drifts: makeJsonCodec(tables.drifts), approvals: makeJsonCodec(tables.approvals), batches: makeJsonCodec(tables.batches),
  residuals: makeJsonCodec(tables.residuals), followups: makeJsonCodec(tables.followups),
  offers: makeJsonCodec(tables.offers), keys: makeJsonCodec(tables.keys),
  leases: makeJsonCodec(tables.leases), bindings: makeJsonCodec(tables.bindings),
  mailbox: makeJsonCodec(tables.mailbox), alerts: makeJsonCodec(tables.alerts),
  baseline: makeJsonCodec(tables.baseline), confirmations: makeJsonCodec(tables.confirmations),
}
const auditCodec = makeJsonCodec(Audit)
const receiptCodec = makeJsonCodec(Receipt)

export function exclusive(file: string): () => void {
  const lock = new DatabaseSync(file)
  try { lock.exec('BEGIN EXCLUSIVE') }
  catch (error) {
    lock.close()
    throw fault('LOCKED', String(error))
  }
  return () => lock.close()
}
function regular(path: string) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.nlink === 1, 'UNSAFE_FILE', path)
}
function install(db: DatabaseSync, plane: 'main' | 'local', workspace: string) {
  const entities = plane === 'main' ? ledger : local
  db.exec(`PRAGMA ${plane}.journal_mode=DELETE; PRAGMA ${plane}.synchronous=FULL;
    CREATE TABLE ${plane}.meta (workspace TEXT PRIMARY KEY) STRICT;`)
  db.prepare(`INSERT INTO ${plane}.meta VALUES (?)`).run(workspace)
  for (const table of [...Object.keys(entities), 'operations']) {
    db.exec(`CREATE TABLE ${plane}.${table} (id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body))) STRICT`)
  }
  if (plane === 'main') db.exec(`
    CREATE TABLE audit (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, track TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))) STRICT;
    CREATE INDEX by_track ON audit(track,seq);
    CREATE TRIGGER immutable_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'append-only'); END;
    CREATE TRIGGER immutable_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'append-only'); END;
    CREATE TRIGGER immutable_replace BEFORE INSERT ON audit WHEN EXISTS(SELECT 1 FROM audit WHERE id=new.id OR seq=new.seq)
      BEGIN SELECT RAISE(ABORT,'append-only'); END;`)
}
function validate(db: DatabaseSync, plane: 'main' | 'local', workspace: string) {
  check(db.prepare(`SELECT workspace FROM ${plane}.meta`).get()?.workspace === workspace, 'STORAGE_MISMATCH')
  check(db.prepare(`PRAGMA ${plane}.journal_mode`).get()?.journal_mode === 'delete', 'UNSAFE_JOURNAL')
  check(db.prepare(`PRAGMA ${plane}.quick_check`).get()?.quick_check === 'ok', 'CORRUPT_DATABASE')
  const names = plane === 'main' ? [...Object.keys(ledger), 'audit'] : Object.keys(local)
  for (const name of [...names, 'operations']) {
    try { db.prepare(`SELECT id,body FROM ${plane}.${name} LIMIT 0`) }
    catch (error) { throw fault('SCHEMA_MISMATCH', `${plane}.${name}: ${String(error).slice(0, 300)}`) }
  }
  db.exec(`PRAGMA ${plane}.synchronous=FULL`)
}
function decodeJson<A>(codec: JsonCodec<A>, value: unknown, location: string): A {
  try {
    check(typeof value === 'string', 'CORRUPT_STATE', `${location}: expected JSON text`)
    return codec.decode(value)
  } catch (error) {
    throw fault('CORRUPT_STATE', `${location}: ${String(error).slice(0, 500)}`)
  }
}
function encodeJson<A>(codec: JsonCodec<A>, value: A, location: string): string {
  try { return codec.encode(value) }
  catch (error) { throw fault('CORRUPT_STATE', `${location}: ${String(error).slice(0, 500)}`) }
}
function named(table: Table) { return `${Object.hasOwn(ledger, table) ? 'main' : 'local'}.${table}` }
function assertKey<K extends Table>(table: K, id: string, value: Row<K>): Row<K> {
  const key = entityKeys[table](value)
  check(key === undefined || key === id, 'CORRUPT_STATE', `${table}/${id}: row key mismatch`)
  return value
}
const entityKeys: { [P in Table]: (x: Row<P>) => string | undefined } = {
  tracks: t => t.trackId, assignments: a => a.trackId, progress: p => p.trackId,
  pendings: p => p.pendingId, submissions: r => r.returnId, decisions: d => d.decision.decisionId,
  drifts: d => d.drift.driftId, approvals: g => g.approval.approvalId, offers: o => o.echo.trackId, bindings: b => b.trackId,
  alerts: a => a.notice.noticeId, mailbox: m => m.id, leases: () => 'root', baseline: () => 'root',
  keys: () => undefined, confirmations: () => undefined,
  batches: v => v.batchId, residuals: v => v.resourceId, followups: v => v.opId,
}

export class SqliteStore implements Store {
  readonly degraded: string | undefined
  readonly #db: DatabaseSync
  readonly #unlock: () => void
  readonly #stmts = new Map<string, StatementSync>()
  constructor(dir: string, workspace: string, create: boolean) {
    const main = join(dir, 'logbook.sqlite')
    const runtime = join(dir, 'local.sqlite')
    this.#unlock = exclusive(join(dir, 'writer.lock.sqlite'))
    let db: DatabaseSync | undefined
    try {
      if (!create) regular(main)
      db = new DatabaseSync(main)
      if (create) install(db, 'main', workspace)
      validate(db, 'main', workspace)
      try {
        if (!create) regular(runtime)
        db.prepare('ATTACH DATABASE ? AS local').run(runtime)
        if (create) install(db, 'local', workspace)
        validate(db, 'local', workspace)
      } catch (error) {
        if (create) throw error
        db.close()
        db = new DatabaseSync(main, { readOnly: true })
        this.degraded = `Local state unavailable; verify delivery and rebind: ${String(error)}`
      }
      this.#db = db
    } catch (error) {
      db?.close()
      this.#unlock()
      throw error
    }
  }
  #stmt(sql: string): StatementSync {
    let s = this.#stmts.get(sql)
    if (!s) {
      s = this.#db.prepare(sql)
      this.#stmts.set(sql, s)
    }
    return s
  }
  close() {
    this.#stmts.clear()
    try { this.#db.close() } finally { this.#unlock() }
  }
  transaction<T>(run: () => T): T {
    check(!this.degraded, 'REPAIR_REQUIRED', this.degraded)
    check(!this.#db.isTransaction, 'NESTED_TRANSACTION')
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      check(!(result instanceof Promise), 'ASYNC_TRANSACTION')
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (!this.#db.isTransaction) throw fault('COMMIT_UNKNOWN', String(error))
      this.#db.exec('ROLLBACK')
      throw error
    }
  }
  get<K extends Table>(table: K, id: string): Row<K> | undefined {
    if (this.degraded && Object.hasOwn(local, table)) throw fault('REPAIR_REQUIRED', this.degraded)
    const row = this.#stmt(`SELECT body FROM ${named(table)} WHERE id=?`).get(id)
    return row && assertKey(table, id, decodeJson(tableCodecs[table], row.body, `${table}/${id}`))
  }
  all<K extends Table>(table: K): readonly Row<K>[] {
    if (this.degraded && Object.hasOwn(local, table)) throw fault('REPAIR_REQUIRED', this.degraded)
    return this.#stmt(`SELECT id,body FROM ${named(table)} ORDER BY rowid`).all()
      .map(row => assertKey(table, String(row.id), decodeJson(tableCodecs[table], row.body, `${table}/${String(row.id)}`)))
  }
  put<K extends Table>(table: K, id: string, value: Row<K>) {
    assertKey(table, id, value)
    const body = encodeJson(tableCodecs[table], value, `${table}/${id}`)
    this.#stmt(`INSERT INTO ${named(table)} VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(id, body)
  }
  remove(table: Table, id: string) { this.#stmt(`DELETE FROM ${named(table)} WHERE id=?`).run(id) }
  append(event: Audit) {
    const body = encodeJson(auditCodec, event, 'audit')
    this.#stmt('INSERT INTO audit(id,track,body) VALUES (?,?,?)').run(event.id, event.trackId, body)
  }
  history(track?: TrackId) {
    const rows = track ? this.#stmt('SELECT * FROM audit WHERE track=? ORDER BY seq').all(track)
      : this.#stmt('SELECT * FROM audit ORDER BY seq').all()
    return rows.map(row => {
      const event = decodeJson(auditCodec, row.body, `audit/${row.seq}`)
      check(row.id === event.id && row.track === event.trackId, 'CORRUPT_STATE', `audit/${row.seq}`)
      return event
    })
  }
  receipt(id: string) {
    const row = this.#stmt('SELECT body FROM main.operations WHERE id=?').get(id)
    if (!row && this.degraded) throw fault('REPAIR_REQUIRED', this.degraded)
    const found = row ?? this.#stmt('SELECT body FROM local.operations WHERE id=?').get(id)
    return found && decodeJson(receiptCodec, found.body, `operations/${id}`)
  }
  remember(id: string, receipt: Receipt, plane: 'main' | 'local') {
    const body = encodeJson(receiptCodec, receipt, 'operations')
    this.#stmt(`INSERT INTO ${plane}.operations VALUES (?,?)`).run(id, body)
  }
}
