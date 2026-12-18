// Canonical SQLite store for projects without a vault. The schema and FTS row format stay
// compatible with 0.5.x/0.6.x (user_version 1). In read-only mode, no directory, file, mode
// change or schema write is ever performed.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, existsSync, lstatSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { terms } from '../core/text.js'
import { matchExpression } from '../core/relevance.js'
import { MemoryUnavailable } from '../core/errors.js'
import { sqliteRowDigest, sqliteFtsDigest } from '../core/tokens.js'

const CANDIDATE_LIMIT = 200
const isBusyError = error => /SQLITE_BUSY|database is locked|database table is locked/i.test(String(error?.errstr ?? error?.message ?? ''))

export class SqliteStore {
  constructor(path, { readOnly = false, onWritePhase = null, busyTimeoutMs = 5000 } = {}) {
    if (!isAbsolute(path)) throw new Error('Memory database path must be absolute')
    this.kind = 'sqlite'
    this.path = path
    this.readOnly = Boolean(readOnly)
    this.onWritePhase = typeof onWritePhase === 'function' ? onWritePhase : null
    this.busyTimeoutMs = Number.isInteger(busyTimeoutMs) && busyTimeoutMs >= 0 ? busyTimeoutMs : 5000
    this.db = null
    this.exists = false
    this.hasSchema = false
    if (this.readOnly) {
      this.#openReadOnly()
      return
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec(`PRAGMA busy_timeout=${this.busyTimeoutMs}; PRAGMA journal_mode=DELETE;`)
      const version = this.db.prepare('PRAGMA user_version').get().user_version
      if (version > 1) throw new Error(`Unsupported memory database version ${version}`)
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id INTEGER PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL,
          revision INTEGER NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
          summary TEXT NOT NULL, evidence TEXT NOT NULL, files TEXT NOT NULL,
          source_session TEXT NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE(project, key)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title, body);
        PRAGMA user_version=1;
      `)
      this.exists = true
      this.hasSchema = true
    } catch (error) { this.db.close(); this.db = null; throw error }
  }

  #openReadOnly() {
    let info
    try { info = lstatSync(this.path) }
    catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        this.exists = false
        this.hasSchema = false
        return
      }
      throw new MemoryUnavailable(`Project memory database is unreadable (${error?.code ?? 'unknown'})`, 'DATABASE_UNAVAILABLE')
    }
    if (!info.isFile()) {
      throw new MemoryUnavailable('Project memory database path is not a regular file', 'DATABASE_UNAVAILABLE')
    }
    const db = new DatabaseSync(this.path, { readOnly: true })
    try {
      db.exec(`PRAGMA busy_timeout=${this.busyTimeoutMs};`)
      const version = db.prepare('PRAGMA user_version').get().user_version
      if (version > 1) throw new Error(`Unsupported memory database version ${version}`)
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('memories', 'memory_fts')").get().n
      this.db = db
      this.exists = true
      this.hasSchema = tables === 2
    } catch (error) { db.close(); throw error }
  }

  #ensureReadHandle() {
    if (this.readOnly && !this.db && existsSync(this.path)) this.#openReadOnly()
    return Boolean(this.db && this.hasSchema)
  }

  close() { this.db?.close(); this.db = null }

  async hasProject(project) {
    if (!this.#ensureReadHandle()) {
      if (this.exists && !this.hasSchema) {
        throw new MemoryUnavailable('Project memory database schema is incomplete or corrupt', 'DATABASE_CORRUPT')
      }
      return false
    }
    return Boolean(this.db.prepare('SELECT 1 FROM memories WHERE project=? LIMIT 1').get(project))
  }

  async revisionOfKey(project, key) {
    if (!this.#ensureReadHandle()) {
      if (this.exists && !this.hasSchema) {
        throw new MemoryUnavailable('Project memory database schema is incomplete or corrupt', 'DATABASE_CORRUPT')
      }
      return 0
    }
    return this.db.prepare('SELECT revision FROM memories WHERE project=? AND key=?').get(project, key)?.revision ?? 0
  }

  async keysOf(project) {
    if (!this.#ensureReadHandle()) {
      if (this.exists && !this.hasSchema) {
        throw new MemoryUnavailable('Project memory database schema is incomplete or corrupt', 'DATABASE_CORRUPT')
      }
      return new Set()
    }
    return new Set(this.db.prepare('SELECT key FROM memories WHERE project=?').all(project).map(row => row.key))
  }

  /**
   * Exact key inspection without swallowing database errors as "absent".
   * Returns `{ state: 'absent' }` | `{ state: 'present', ... }` | `{ state: 'occupied', reason }`.
   */
  async inspectKey(project, key) {
    try {
      if (!this.#ensureReadHandle()) {
        if (this.exists && !this.hasSchema) {
          return { state: 'occupied', reason: 'DB_CORRUPT', backend: 'sqlite', project, key }
        }
        return { state: 'absent' }
      }
      const row = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE project=? AND key=?').get(project, key)
      if (!row) return { state: 'absent' }
      const ftsRow = this.db.prepare('SELECT title, body FROM memory_fts WHERE rowid=?').get(row.id)
      const expectedTitle = terms(`${row.key} ${row.title}`).join(' ')
      const expectedBody = terms(`${row.summary} ${row.evidence}`).join(' ')
      const contentDigest = sqliteRowDigest(row)
      const ftsDigest = ftsRow ? sqliteFtsDigest(ftsRow.title, ftsRow.body) : null
      const ftsConsistent = Boolean(ftsRow && ftsRow.title === expectedTitle && ftsRow.body === expectedBody)
      let files
      try { files = JSON.parse(row.files) } catch { files = [] }
      return {
        state: 'present',
        backend: 'sqlite',
        project,
        key,
        revision: row.revision,
        contentDigest,
        ftsDigest,
        ftsConsistent,
        hasFts: Boolean(ftsRow),
        rowId: row.id,
        updatedAt: row.updated_at,
        record: {
          key: row.key, revision: row.revision, title: row.title, kind: row.kind, status: 'verified',
          summary: row.summary, evidence: row.evidence, source_session: row.source_session,
          updated_at: row.updated_at, files,
        },
      }
    } catch (error) {
      if (isBusyError(error)) throw Object.assign(new Error('Project memory database is busy; retry later'), { code: 'STORE_BUSY', outcome: 'NOT_APPLIED' })
      return { state: 'occupied', reason: 'DB_CORRUPT', backend: 'sqlite', project, key }
    }
  }

  /** Verify whether `memory_fts` still holds a row for `rowId` (used by crash recovery). */
  async hasFtsRow(rowId) {
    if (!Number.isSafeInteger(rowId)) return false
    if (!this.#ensureReadHandle()) return false
    return Boolean(this.db.prepare('SELECT 1 FROM memory_fts WHERE rowid=? LIMIT 1').get(rowId))
  }

  /**
   * Inspect which record (if any) currently owns `rowId` in `memories` and whether `memory_fts`
   * at `rowId` matches that owner's exact tokens. Used by delete crash reconciliation to
   * distinguish legitimate SQLite rowid reuse by another valid record from a true orphan FTS row.
   */
  async inspectRowIdOwner(rowId) {
    if (!Number.isSafeInteger(rowId)) return { hasRow: false, hasFts: false, owner: null, ftsConsistent: false }
    if (!this.#ensureReadHandle()) return { hasRow: false, hasFts: false, owner: null, ftsConsistent: false }
    const row = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE id=?').get(rowId)
    const ftsRow = this.db.prepare('SELECT title, body FROM memory_fts WHERE rowid=?').get(rowId)
    if (!row) {
      return { hasRow: false, hasFts: Boolean(ftsRow), owner: null, ftsConsistent: false }
    }
    const expectedTitle = terms(`${row.key} ${row.title}`).join(' ')
    const expectedBody = terms(`${row.summary} ${row.evidence}`).join(' ')
    const ftsConsistent = Boolean(ftsRow && ftsRow.title === expectedTitle && ftsRow.body === expectedBody)
    return {
      hasRow: true,
      hasFts: Boolean(ftsRow),
      ftsConsistent,
      owner: {
        id: row.id,
        project: row.project,
        key: row.key,
        revision: row.revision,
        contentDigest: sqliteRowDigest(row),
      },
    }
  }

  #doc(row) {
    return { id: row.id, key: row.key, title: row.title, kind: row.kind, status: 'verified', updatedAt: row.updated_at,
      titleTerms: new Set(row.tt ? row.tt.split(' ') : []), bodyTerms: new Set(row.bt ? row.bt.split(' ') : []) }
  }

  async candidates(project, prepared) {
    if (!this.#ensureReadHandle()) {
      return { docs: [], stats: { total: 0, df: new Map() }, diagnostics: { degraded: null, database_exists: this.exists } }
    }
    const select = 'SELECT m.id, m.key, m.title, m.kind, m.updated_at, f.title AS tt, f.body AS bt FROM memory_fts f JOIN memories m ON m.id=f.rowid'
    const docs = new Map()
    const expression = matchExpression(prepared)
    if (expression) for (const row of this.db.prepare(`${select} WHERE memory_fts MATCH ? AND m.project=? ORDER BY bm25(memory_fts, 4.0, 1.0) LIMIT ${CANDIDATE_LIMIT}`).all(expression, project)) docs.set(row.id, this.#doc(row))
    const keys = [...prepared.keys].slice(0, 64)
    if (keys.length) for (const row of this.db.prepare(`${select} WHERE m.project=? AND m.key IN (${keys.map(() => '?').join(',')})`).all(project, ...keys)) docs.set(row.id, this.#doc(row))
    const count = this.db.prepare('SELECT count(*) AS n FROM memory_fts f JOIN memories m ON m.id=f.rowid WHERE memory_fts MATCH ? AND m.project=?')
    const df = new Map(prepared.terms.map(term => [term, count.get(matchExpression({ terms: [term] }), project).n]))
    const total = this.db.prepare('SELECT count(*) AS n FROM memories WHERE project=?').get(project).n
    return { docs: [...docs.values()], stats: { total, df }, diagnostics: { degraded: null, database_exists: true } }
  }

  async recent(project, limit) {
    if (!this.#ensureReadHandle()) {
      return { docs: [], diagnostics: { degraded: null, database_exists: this.exists } }
    }
    const rows = this.db.prepare(`SELECT m.id, m.key, m.title, m.kind, m.updated_at, f.title AS tt, f.body AS bt FROM memories m LEFT JOIN memory_fts f ON f.rowid=m.id
      WHERE m.project=? ORDER BY m.updated_at DESC, m.key LIMIT ?`).all(project, limit)
    return { docs: rows.map(row => this.#doc(row)), diagnostics: { degraded: null, database_exists: true } }
  }

  async load(project, doc) {
    if (!this.#ensureReadHandle()) return null
    const row = this.db.prepare('SELECT m.*, f.title AS tt, f.body AS bt FROM memories m LEFT JOIN memory_fts f ON f.rowid=m.id WHERE m.id=? AND m.project=?').get(doc.id, project)
    if (!row) return null
    let files
    try { files = JSON.parse(row.files) } catch { files = [] }
    return {
      doc: this.#doc(row),
      record: {
        key: row.key, revision: row.revision, title: row.title, kind: row.kind, status: 'verified',
        summary: row.summary, evidence: row.evidence, source_session: row.source_session, updated_at: row.updated_at, files,
      },
      meta: {
        contentDigest: sqliteRowDigest(row),
        rowId: row.id,
      },
    }
  }

  /** Compute deterministic post-state digests prior to ledger PREPARE. */
  prepareSave(project, input, files, sourceSession, updatedAt = Date.now(), targetRevision = null) {
    const { key, title, kind, summary, evidence, expected } = input
    const revision = Number.isSafeInteger(targetRevision) && targetRevision >= 1 ? targetRevision : expected + 1
    const filesJson = JSON.stringify(files)
    const titleTokens = terms(`${key} ${title}`).join(' ')
    const bodyTokens = terms(`${summary} ${evidence}`).join(' ')
    const contentDigest = sqliteRowDigest({
      project, key, revision, title, kind, summary, evidence,
      files: filesJson, source_session: sourceSession, updated_at: updatedAt,
    })
    const ftsDigest = sqliteFtsDigest(titleTokens, bodyTokens)
    return {
      project, key, title, kind, summary, evidence, files, filesJson, sourceSession,
      updatedAt, revision, titleTokens, bodyTokens, contentDigest, ftsDigest,
    }
  }

  async save(project, input, files, sourceSession, _signal = null, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const { key, title, kind, summary, evidence, expected } = input
    const targetRevision = Number.isSafeInteger(options.targetRevision) && options.targetRevision >= 1
      ? options.targetRevision
      : expected + 1
    const updatedAt = Number.isSafeInteger(options.updatedAt) ? options.updatedAt : Date.now()
    const filesJson = JSON.stringify(files)
    const titleTokens = terms(`${key} ${title}`).join(' ')
    const bodyTokens = terms(`${summary} ${evidence}`).join(' ')
    const onWritePhase = typeof options.onWritePhase === 'function' ? options.onWritePhase : this.onWritePhase

    let began = false
    let committed = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
      began = true
      const old = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE project=? AND key=?').get(project, key)
      if (options.expectAbsent) {
        if (old) throw Object.assign(new Error(`Memory revision changed; search it again before replacing it (current ${old.revision})`), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      } else {
        if ((old?.revision ?? 0) !== expected) {
          throw Object.assign(new Error(`Memory revision changed; search it again before replacing it (current ${old?.revision ?? 0})`), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
        }
        if (options.expectedContentDigest) {
          if (!old || sqliteRowDigest(old) !== options.expectedContentDigest) {
            throw Object.assign(new Error('Memory content changed; search it again before replacing it'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
          }
        }
      }
      if (options.legacyVerify) {
        const lv = options.legacyVerify
        const legacyRow = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE project=? AND key=?').get(lv.project, lv.key)
        if (!legacyRow || legacyRow.revision !== lv.revision || sqliteRowDigest(legacyRow) !== lv.contentDigest) {
          throw Object.assign(new Error('Legacy source record changed before migration; search it again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
        }
      }

      this.db.prepare(`INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project,key) DO UPDATE SET
        revision=excluded.revision,title=excluded.title,kind=excluded.kind,summary=excluded.summary,
        evidence=excluded.evidence,files=excluded.files,source_session=excluded.source_session,updated_at=excluded.updated_at`)
        .run(project, key, targetRevision, title, kind, summary, evidence, filesJson, sourceSession, updatedAt)
      const row = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE project=? AND key=?').get(project, key)
      this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(row.id)
      // Same token format as 0.5.x/0.6.x so a rollback still finds these rows.
      this.db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)').run(row.id, titleTokens, bodyTokens)
      if (onWritePhase) await onWritePhase('before-commit', { path: this.path, project, key })
      this.db.exec('COMMIT')
      committed = true
      if (onWritePhase) await onWritePhase('after-commit', { path: this.path, project, key })
      return {
        key,
        revision: targetRevision,
        updated_at: updatedAt,
        files,
        content_digest: sqliteRowDigest(row),
        fts_digest: sqliteFtsDigest(titleTokens, bodyTokens),
        row_id: row.id,
      }
    } catch (error) {
      if (began && !committed) {
        try { this.db.exec('ROLLBACK') } catch { /* ignore rollback error after failed commit */ }
      }
      if (!committed && isBusyError(error)) {
        throw Object.assign(new Error('Project memory database is busy; retry later'), { code: 'STORE_BUSY', outcome: 'NOT_APPLIED' })
      }
      throw error
    }
  }

  async forget(project, key, revision, _signal = null, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const onDeletePhase = typeof options.onDeletePhase === 'function' ? options.onDeletePhase : null
    let began = false
    let committed = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
      began = true
      const row = this.db.prepare('SELECT id, project, key, revision, title, kind, summary, evidence, files, source_session, updated_at FROM memories WHERE project=? AND key=?').get(project, key)
      if (!row || row.revision !== revision) {
        throw Object.assign(new Error('Memory missing or revision changed; search it again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
      if (Number.isSafeInteger(options.expectedRowId) && row.id !== options.expectedRowId) {
        throw Object.assign(new Error('Memory row identity changed; search it again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
      if (options.expectedContentDigest && sqliteRowDigest(row) !== options.expectedContentDigest) {
        throw Object.assign(new Error('Memory content changed; search it again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
      this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(row.id)
      this.db.prepare('DELETE FROM memories WHERE id=?').run(row.id)
      if (onDeletePhase) await onDeletePhase('before-remove-commit', { path: this.path, project, key, rowId: row.id })
      this.db.exec('COMMIT')
      committed = true
      if (onDeletePhase) await onDeletePhase('after-remove-commit', { path: this.path, project, key, rowId: row.id })
      return { forgotten: key, row_id: row.id }
    } catch (error) {
      if (began && !committed) {
        try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      }
      if (!committed && isBusyError(error)) {
        throw Object.assign(new Error('Project memory database is busy; retry later'), { code: 'STORE_BUSY', outcome: 'NOT_APPLIED' })
      }
      throw error
    }
  }

  status() { return { backend: 'sqlite', database: this.path, read_only: this.readOnly, database_exists: this.exists } }
}
