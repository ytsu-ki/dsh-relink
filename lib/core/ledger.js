// Lightweight per-canonical-repository SQLite operation ledger in stateDir/ledger/.
// Persists store-group epoch, per-key generations, confirmed legacy masks and in-flight
// operation intents/receipts. Never stores note content, credentials or model inputs,
// and never writes or locks during read-only inspection.
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { MemoryUnavailable } from './errors.js'
import { digestHex } from './tokens.js'

export const LEDGER_SCHEMA_VERSION = 1
export const PENDING_STATUSES = Object.freeze(['PREPARED', 'COMMITTED_PENDING', 'OUTCOME_UNKNOWN'])
const REQUIRED_TABLES = ['ledger_meta', 'key_generations', 'legacy_masks', 'operations']

const isBusyError = error => /SQLITE_BUSY|database is locked|database table is locked/i.test(String(error?.errstr ?? error?.message ?? ''))
const isReadOnlyError = error => /SQLITE_READONLY|SQLITE_CANTOPEN|attempt to write a readonly|readonly database|EACCES|EROFS|EPERM|ENOTDIR/i.test(String(error?.errstr ?? error?.code ?? error?.message ?? ''))
const isCorruptError = error => /SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database|malformed|disk image/i.test(String(error?.errstr ?? error?.message ?? ''))

export function canonicalLocation(path) {
  if (!path || typeof path !== 'string') return ''
  try { return realpathSync(path) }
  catch { return resolve(path) }
}

export function ledgerFilePath(stateDir, canonicalProject) {
  if (!stateDir || !canonicalProject) return ''
  return resolve(stateDir, 'ledger', `${digestHex(canonicalProject).slice(0, 32)}.sqlite`)
}

export function ledgerAnchorPath(stateDir, canonicalProject) {
  if (!stateDir || !canonicalProject) return ''
  return resolve(stateDir, 'ledger-anchors', `${digestHex(canonicalProject).slice(0, 32)}.json`)
}

export function ledgerAnchorPathFromLedger(ledgerPath) {
  if (!ledgerPath) return ''
  const base = basename(ledgerPath, '.sqlite')
  return resolve(dirname(ledgerPath), '..', 'ledger-anchors', `${base}.json`)
}

function probeAnchorExists(anchorPath) {
  if (!anchorPath) return { exists: false, unreadable: false }
  try {
    lstatSync(anchorPath)
    return { exists: true, unreadable: false }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, unreadable: false }
    }
    return { exists: true, unreadable: true, code: error?.code ?? 'unknown' }
  }
}

function writeAnchorAtomically(anchorPath, payload) {
  if (!anchorPath) return
  try {
    lstatSync(anchorPath)
    return
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw Object.assign(new MemoryUnavailable(`Operation ledger anchor cannot be accessed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
    }
  }
  try {
    mkdirSync(dirname(anchorPath), { recursive: true, mode: 0o700 })
  } catch (error) {
    throw Object.assign(new MemoryUnavailable(`Operation ledger anchor directory is not writable (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
  }
  const tmp = `${anchorPath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    try {
      linkSync(tmp, anchorPath)
    } catch (linkError) {
      if (linkError?.code === 'EEXIST') {
        // Another writer already created the anchor.
      } else if (linkError?.code === 'EXDEV' || linkError?.code === 'EPERM' || linkError?.code === 'ENOTSUP' || linkError?.code === 'EOPNOTSUPP') {
        let already = false
        try { lstatSync(anchorPath); already = true } catch { already = false }
        if (!already) renameSync(tmp, anchorPath)
      } else {
        throw linkError
      }
    }
  } catch (error) {
    if (error instanceof MemoryUnavailable || error?.outcome) throw error
    throw Object.assign(new MemoryUnavailable(`Operation ledger anchor write failed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
  } finally {
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      project_digest TEXT NOT NULL,
      primary_backend TEXT NOT NULL,
      primary_store_digest TEXT NOT NULL,
      store_epoch TEXT NOT NULL,
      epoch_number INTEGER NOT NULL,
      next_gen_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS key_generations (
      key TEXT PRIMARY KEY,
      active_generation TEXT,
      status TEXT NOT NULL,
      backend TEXT NOT NULL,
      slot_digest TEXT NOT NULL,
      revision INTEGER,
      content_digest TEXT,
      last_op_id TEXT,
      isolation_reason TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS legacy_masks (
      key TEXT NOT NULL,
      source_backend TEXT NOT NULL,
      source_slot_digest TEXT NOT NULL,
      source_content_digest TEXT,
      reason TEXT NOT NULL,
      op_id TEXT NOT NULL,
      target_generation TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (key, source_backend, source_slot_digest)
    );

    CREATE TABLE IF NOT EXISTS operations (
      op_id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      op_type TEXT NOT NULL,
      status TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      source_backend TEXT,
      source_slot_digest TEXT,
      source_is_legacy INTEGER NOT NULL,
      source_generation TEXT,
      source_revision INTEGER,
      source_content_digest TEXT,
      source_rowid INTEGER,
      source_token_digest TEXT,
      source_session TEXT,
      target_backend TEXT,
      target_slot_digest TEXT,
      target_generation TEXT,
      target_revision INTEGER,
      target_updated_at INTEGER,
      target_content_digest TEXT,
      target_fts_digest TEXT,
      target_pre_revision INTEGER,
      target_pre_content_digest TEXT,
      temp_slot TEXT,
      trash_slot TEXT,
      history_slot TEXT,
      mask_targets_json TEXT,
      result_code TEXT,
      result_json TEXT,
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ops_key_status ON operations(key, status);
    CREATE INDEX IF NOT EXISTS idx_ops_token_digest ON operations(source_token_digest);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_one_pending_per_key
      ON operations(key)
      WHERE status IN ('PREPARED', 'COMMITTED_PENDING', 'OUTCOME_UNKNOWN');
    PRAGMA user_version=${LEDGER_SCHEMA_VERSION};
  `)
}

function ensureOperationsColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(operations)').all().map(col => col.name))
  const additions = [
    ['source_session', 'TEXT'],
    ['target_pre_revision', 'INTEGER'],
    ['target_pre_content_digest', 'TEXT'],
  ]
  for (const [name, type] of additions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE operations ADD COLUMN ${name} ${type}`)
    }
  }
}

function verifyTablesAndMeta(db, { projectDigest, primaryBackend, primaryStoreDigest }) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version !== LEDGER_SCHEMA_VERSION) {
    return { ok: false, code: 'LEDGER_CORRUPT', reason: `Unsupported ledger version ${version}` }
  }
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(',')})`).all(...REQUIRED_TABLES)
  if (rows.length !== REQUIRED_TABLES.length) {
    return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger schema is incomplete' }
  }
  const meta = db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
  if (!meta) {
    return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger metadata row is missing' }
  }
  if (projectDigest && meta.project_digest !== projectDigest) {
    return { ok: false, code: 'STATE_IDENTITY_MISMATCH', reason: 'Ledger project identity does not match canonical repository' }
  }
  if (primaryBackend && meta.primary_backend !== primaryBackend) {
    return { ok: false, code: 'STATE_IDENTITY_MISMATCH', reason: 'Ledger primary backend does not match configured backend' }
  }
  if (primaryStoreDigest && meta.primary_store_digest !== primaryStoreDigest) {
    return { ok: false, code: 'STATE_IDENTITY_MISMATCH', reason: 'Ledger store location does not match configured store' }
  }
  return { ok: true, meta }
}

/**
 * Pure read-only ledger inspection: zero directory, file or lock creation, zero repair attempts.
 * Fails closed on corrupt/unreadable/mismatched ledgers.
 */
export function inspectLedgerReadOnly({
  ledgerPath,
  projectDigest = '',
  primaryBackend = '',
  primaryStoreDigest = '',
  busyTimeoutMs = 3000,
}) {
  if (!ledgerPath) {
    return {
      ok: true,
      missing: true,
      meta: null,
      generations: new Map(),
      masks: [],
      pendingOps: [],
      isolatedKeys: new Set(),
    }
  }
  let info
  try {
    info = lstatSync(ledgerPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const anchor = probeAnchorExists(ledgerAnchorPathFromLedger(ledgerPath))
      if (anchor.exists) {
        return {
          ok: false,
          code: anchor.unreadable ? 'LEDGER_UNREADABLE' : 'LEDGER_MISSING',
          reason: 'Operation ledger file is missing while repository ledger anchor exists',
        }
      }
      return {
        ok: true,
        missing: true,
        meta: null,
        generations: new Map(),
        masks: [],
        pendingOps: [],
        isolatedKeys: new Set(),
      }
    }
    if (error?.code === 'ENOTDIR') {
      return {
        ok: true,
        missing: true,
        degraded: 'ledger-unavailable:ENOTDIR',
        meta: null,
        generations: new Map(),
        masks: [],
        pendingOps: [],
        isolatedKeys: new Set(),
      }
    }
    return { ok: false, code: 'LEDGER_UNREADABLE', reason: `Ledger stat failed (${error?.code ?? 'unknown'})` }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger path is not a regular file' }
  }
  let db = null
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`)
    const verified = verifyTablesAndMeta(db, { projectDigest, primaryBackend, primaryStoreDigest })
    if (!verified.ok) return verified
    const generations = new Map()
    const isolatedKeys = new Set()
    for (const row of db.prepare('SELECT * FROM key_generations').all()) {
      generations.set(row.key, row)
      if (row.status === 'isolated') isolatedKeys.add(row.key)
    }
    const masks = db.prepare('SELECT * FROM legacy_masks').all()
    const pendingOps = db.prepare(
      `SELECT * FROM operations WHERE status IN (${PENDING_STATUSES.map(() => '?').join(',')}) ORDER BY created_at ASC`,
    ).all(...PENDING_STATUSES)
    for (const op of pendingOps) isolatedKeys.add(op.key)
    return {
      ok: true,
      missing: false,
      meta: verified.meta,
      generations,
      masks,
      pendingOps,
      isolatedKeys,
    }
  } catch (error) {
    if (isBusyError(error)) return { ok: false, code: 'STORE_BUSY', reason: 'Operation ledger is busy' }
    if (isCorruptError(error)) return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Operation ledger is corrupt' }
    return { ok: false, code: 'LEDGER_UNREADABLE', reason: 'Operation ledger cannot be read' }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/** Read one operation record by op_id in read-only mode (zero writes). */
export function readOperationReadOnly({ ledgerPath, opId, projectDigest = '', primaryBackend = '', primaryStoreDigest = '', busyTimeoutMs = 3000 }) {
  if (!ledgerPath || !opId) return { ok: true, missing: true, operation: null }
  let info
  try { info = lstatSync(ledgerPath) }
  catch (error) {
    if (error?.code === 'ENOENT') {
      const anchor = probeAnchorExists(ledgerAnchorPathFromLedger(ledgerPath))
      if (anchor.exists) {
        return {
          ok: false,
          code: anchor.unreadable ? 'LEDGER_UNREADABLE' : 'LEDGER_MISSING',
          reason: 'Operation ledger file is missing while repository ledger anchor exists',
        }
      }
      return { ok: true, missing: true, operation: null }
    }
    return { ok: false, code: 'LEDGER_UNREADABLE', reason: 'Ledger is unreadable' }
  }
  if (info.isSymbolicLink() || !info.isFile()) return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger is not a regular file' }
  let db = null
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`)
    const verified = verifyTablesAndMeta(db, { projectDigest, primaryBackend, primaryStoreDigest })
    if (!verified.ok) return verified
    const operation = db.prepare('SELECT * FROM operations WHERE op_id=?').get(opId) ?? null
    return { ok: true, missing: false, meta: verified.meta, operation }
  } catch (error) {
    if (isBusyError(error)) return { ok: false, code: 'STORE_BUSY', reason: 'Operation ledger is busy' }
    if (isCorruptError(error)) return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Operation ledger is corrupt' }
    return { ok: false, code: 'LEDGER_UNREADABLE', reason: 'Operation ledger cannot be read' }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function makeTxHandle(db) {
  return {
    getMeta() {
      return db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
    },

    allocateGeneration() {
      const meta = db.prepare('SELECT next_gen_seq FROM ledger_meta WHERE id = 1').get()
      const seq = meta.next_gen_seq
      const now = Date.now()
      db.prepare('UPDATE ledger_meta SET next_gen_seq = ?, updated_at = ? WHERE id = 1').run(seq + 1, now)
      return `gen_${seq}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    },

    bumpEpoch() {
      const meta = db.prepare('SELECT epoch_number, next_gen_seq FROM ledger_meta WHERE id = 1').get()
      const nextEpochNumber = meta.epoch_number + 1
      const nextEpochId = `ep_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const now = Date.now()
      db.prepare('UPDATE ledger_meta SET store_epoch = ?, epoch_number = ?, updated_at = ? WHERE id = 1')
        .run(nextEpochId, nextEpochNumber, now)
      return db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
    },

    getKeyState(key) {
      return db.prepare('SELECT * FROM key_generations WHERE key = ?').get(key) ?? null
    },

    setKeyState({ key, activeGeneration, status, backend, slotDigest, revision, contentDigest, lastOpId, isolationReason = null }) {
      const now = Date.now()
      db.prepare(`
        INSERT INTO key_generations(key, active_generation, status, backend, slot_digest, revision, content_digest, last_op_id, isolation_reason, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          active_generation=excluded.active_generation,
          status=excluded.status,
          backend=excluded.backend,
          slot_digest=excluded.slot_digest,
          revision=excluded.revision,
          content_digest=excluded.content_digest,
          last_op_id=excluded.last_op_id,
          isolation_reason=excluded.isolation_reason,
          updated_at=excluded.updated_at
      `).run(
        key,
        activeGeneration ?? null,
        status,
        backend,
        slotDigest,
        revision ?? null,
        contentDigest ?? null,
        lastOpId ?? null,
        isolationReason ?? null,
        now,
      )
    },

    markKeyIsolated(key, backend, slotDigest, opId, reason) {
      const prev = db.prepare('SELECT * FROM key_generations WHERE key = ?').get(key)
      const now = Date.now()
      db.prepare(`
        INSERT INTO key_generations(key, active_generation, status, backend, slot_digest, revision, content_digest, last_op_id, isolation_reason, updated_at)
        VALUES(?, ?, 'isolated', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          status='isolated',
          last_op_id=excluded.last_op_id,
          isolation_reason=excluded.isolation_reason,
          updated_at=excluded.updated_at
      `).run(
        key,
        prev?.active_generation ?? null,
        prev?.backend ?? backend,
        prev?.slot_digest ?? slotDigest,
        prev?.revision ?? null,
        prev?.content_digest ?? null,
        opId,
        reason,
        now,
      )
    },

    getMasksForKey(key) {
      return db.prepare('SELECT * FROM legacy_masks WHERE key = ?').all(key)
    },

    upsertMask({ key, sourceBackend, sourceSlotDigest, sourceContentDigest = null, reason, opId, targetGeneration = null }) {
      const now = Date.now()
      db.prepare(`
        INSERT INTO legacy_masks(key, source_backend, source_slot_digest, source_content_digest, reason, op_id, target_generation, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key, source_backend, source_slot_digest) DO UPDATE SET
          source_content_digest=COALESCE(excluded.source_content_digest, legacy_masks.source_content_digest),
          reason=excluded.reason,
          op_id=excluded.op_id,
          target_generation=COALESCE(excluded.target_generation, legacy_masks.target_generation)
      `).run(key, sourceBackend, sourceSlotDigest, sourceContentDigest, reason, opId, targetGeneration, now)
    },

    getOperation(opId) {
      return db.prepare('SELECT * FROM operations WHERE op_id = ?').get(opId) ?? null
    },

    getPendingOpForKey(key) {
      return db.prepare(
        `SELECT * FROM operations WHERE key = ? AND status IN (${PENDING_STATUSES.map(() => '?').join(',')}) LIMIT 1`,
      ).get(key, ...PENDING_STATUSES) ?? null
    },

    getPendingOps() {
      return db.prepare(
        `SELECT * FROM operations WHERE status IN (${PENDING_STATUSES.map(() => '?').join(',')}) ORDER BY created_at ASC`,
      ).all(...PENDING_STATUSES)
    },

    findDeleteOpByTokenDigest(key, tokenDigest) {
      if (!tokenDigest) return null
      return db.prepare(
        `SELECT * FROM operations WHERE key = ? AND source_token_digest = ? AND op_type IN ('delete_legacy', 'delete_primary') ORDER BY created_at DESC LIMIT 1`,
      ).get(key, tokenDigest) ?? null
    },

    insertPreparedOp(op) {
      const now = Date.now()
      db.prepare(`
        INSERT INTO operations(
          op_id, key, op_type, status, request_digest,
          source_backend, source_slot_digest, source_is_legacy, source_generation, source_revision, source_content_digest, source_rowid, source_token_digest, source_session,
          target_backend, target_slot_digest, target_generation, target_revision, target_updated_at, target_content_digest, target_fts_digest, target_pre_revision, target_pre_content_digest,
          temp_slot, trash_slot, history_slot, mask_targets_json,
          result_code, result_json, error_code, created_at, updated_at
        ) VALUES(
          ?, ?, ?, 'PREPARED', ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          NULL, NULL, NULL, ?, ?
        )
      `).run(
        op.opId, op.key, op.opType, op.requestDigest,
        op.sourceBackend ?? null, op.sourceSlotDigest ?? null, op.sourceIsLegacy ? 1 : 0, op.sourceGeneration ?? null,
        op.sourceRevision ?? null, op.sourceContentDigest ?? null, op.sourceRowId ?? null, op.sourceTokenDigest ?? null, op.sourceSession ?? null,
        op.targetBackend ?? null, op.targetSlotDigest ?? null, op.targetGeneration ?? null,
        op.targetRevision ?? null, op.targetUpdatedAt ?? null, op.targetContentDigest ?? null, op.targetFtsDigest ?? null,
        op.targetPreRevision ?? null, op.targetPreContentDigest ?? null,
        op.tempSlot ?? null, op.trashSlot ?? null, op.historySlot ?? null,
        op.maskTargets ? JSON.stringify(op.maskTargets) : null,
        now, now,
      )
      return db.prepare('SELECT * FROM operations WHERE op_id = ?').get(op.opId)
    },

    updateOpStatus(opId, status, { resultCode = status, resultObj = null, errorCode = null } = {}) {
      const now = Date.now()
      db.prepare(`
        UPDATE operations
        SET status = ?, result_code = ?, result_json = ?, error_code = ?, updated_at = ?
        WHERE op_id = ?
      `).run(status, resultCode, resultObj ? JSON.stringify(resultObj) : null, errorCode, now, opId)
      return db.prepare('SELECT * FROM operations WHERE op_id = ?').get(opId)
    },
  }
}

/**
 * Run one serialized SQLite `BEGIN IMMEDIATE` transaction against the per-repo ledger.
 * Lock acquisition order is always: in-process queue -> ledger BEGIN IMMEDIATE -> backend.
 * If `requireExisting` is true, refuses to create a fresh ledger when missing.
 */
export async function withLedgerWriteTransaction({
  ledgerPath,
  projectDigest,
  primaryBackend,
  primaryStoreDigest,
  busyTimeoutMs = 5000,
  requireExisting = false,
  initialEpochNumber = 1,
  signal = null,
  queue = null,
}, operation) {
  const run = async () => {
    signal?.throwIfAborted()
    if (!ledgerPath) {
      throw Object.assign(new MemoryUnavailable('Operation ledger path is unavailable', 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
    }
    const anchorPath = ledgerAnchorPathFromLedger(ledgerPath)
    let existed = false
    try {
      const info = lstatSync(ledgerPath)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw Object.assign(new MemoryUnavailable('Operation ledger path is not a regular file', 'LEDGER_CORRUPT'), { outcome: 'NOT_APPLIED' })
      }
      existed = true
    } catch (error) {
      if (error instanceof MemoryUnavailable) throw error
      if (error?.code === 'ENOENT') {
        const anchor = probeAnchorExists(anchorPath)
        if (requireExisting || anchor.exists) {
          const code = anchor.unreadable ? 'LEDGER_UNWRITABLE' : 'LEDGER_MISSING'
          throw Object.assign(
            new MemoryUnavailable('Operation ledger is missing for this store epoch; restore stateDir or refresh epoch explicitly', code),
            { outcome: 'NOT_APPLIED' },
          )
        }
      } else {
        throw Object.assign(new MemoryUnavailable(`Operation ledger cannot be accessed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
      }
    }

    try {
      mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 })
    } catch (error) {
      throw Object.assign(new MemoryUnavailable(`Operation ledger directory is not writable (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
    }

    // Atomically bootstrap a brand-new ledger via temp file + exclusive hard link so
    // `ledgerPath` is NEVER observed as a 0-byte/half-initialized SQLite file on rollback or SIGKILL.
    if (!existed) {
      const initTmp = `${ledgerPath}.${randomUUID()}.init`
      let initDb = null
      try {
        initDb = new DatabaseSync(initTmp)
        try { chmodSync(initTmp, 0o600) } catch { /* ignore */ }
        initDb.exec('PRAGMA journal_mode=DELETE;')
        initSchema(initDb)
        const now = Date.now()
        const epochId = `ep_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        initDb.prepare(`
          INSERT INTO ledger_meta(id, schema_version, project_digest, primary_backend, primary_store_digest, store_epoch, epoch_number, next_gen_seq, created_at, updated_at)
          VALUES(1, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(LEDGER_SCHEMA_VERSION, projectDigest, primaryBackend, primaryStoreDigest, epochId, initialEpochNumber, now, now)
        initDb.close()
        initDb = null
        try {
          linkSync(initTmp, ledgerPath)
        } catch (linkError) {
          if (linkError?.code === 'EEXIST') {
            // Another writer won the bootstrap race; proceed to open the winning ledger.
          } else if (linkError?.code === 'EXDEV' || linkError?.code === 'EPERM' || linkError?.code === 'ENOTSUP' || linkError?.code === 'EOPNOTSUPP') {
            let alreadyExists = false
            try { lstatSync(ledgerPath); alreadyExists = true } catch { alreadyExists = false }
            if (!alreadyExists) renameSync(initTmp, ledgerPath)
          } else {
            throw linkError
          }
        }
      } catch (error) {
        try { initDb?.close() } catch { /* ignore */ }
        if (error instanceof MemoryUnavailable || error?.outcome) throw error
        if (isReadOnlyError(error)) {
          throw Object.assign(new MemoryUnavailable('Operation ledger is not writable', 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
        }
        throw Object.assign(new MemoryUnavailable(`Operation ledger initialization failed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
      } finally {
        try { initDb?.close() } catch { /* ignore */ }
        try { unlinkSync(initTmp) } catch { /* ignore */ }
      }
    }

    let db = null
    let began = false
    let committed = false
    try {
      db = new DatabaseSync(ledgerPath)
      try { chmodSync(ledgerPath, 0o600) } catch { /* ignore on filesystems that disallow chmod */ }
      db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA journal_mode=DELETE;`)
      db.exec('BEGIN IMMEDIATE')
      began = true

      const verified = verifyTablesAndMeta(db, { projectDigest, primaryBackend, primaryStoreDigest })
      if (!verified.ok) {
        throw Object.assign(new MemoryUnavailable(verified.reason, verified.code), { outcome: 'NOT_APPLIED' })
      }
      ensureOperationsColumns(db)
      writeAnchorAtomically(anchorPath, {
        schema: 1,
        project_digest: verified.meta.project_digest,
        primary_backend: verified.meta.primary_backend,
        primary_store_digest: verified.meta.primary_store_digest,
        created_at: verified.meta.created_at,
      })

      const tx = makeTxHandle(db)
      const outcome = await operation(tx)
      db.exec('COMMIT')
      committed = true
      if (outcome && typeof outcome === 'object' && outcome._commitAndThrow) {
        throw outcome._commitAndThrow
      }
      return outcome
    } catch (error) {
      if (began && !committed) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
      }
      if (error instanceof MemoryUnavailable || error?.outcome) throw error
      if (isBusyError(error)) {
        throw Object.assign(new Error('Project memory ledger is busy; retry later'), { code: 'STORE_BUSY', outcome: 'NOT_APPLIED' })
      }
      if (isCorruptError(error)) {
        throw Object.assign(new MemoryUnavailable('Operation ledger is corrupt', 'LEDGER_CORRUPT'), { outcome: 'NOT_APPLIED' })
      }
      if (isReadOnlyError(error)) {
        throw Object.assign(new MemoryUnavailable('Operation ledger is not writable', 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
      }
      throw error
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }
  return queue ? queue.run(ledgerPath, run) : run()
}

/**
 * Standalone read-only summary of all ledgers and v1 tombstones under `stateDir` (for scripts/migrate.mjs).
 * Never creates files, directories or locks.
 */
export function inspectLedgerFileSummary(ledgerPath) {
  const res = inspectLedgerReadOnly({ ledgerPath })
  if (!res.ok) {
    return { ok: false, code: res.code, reason: res.reason }
  }
  if (res.missing) return { ok: true, missing: true }
  return {
    ok: true,
    missing: false,
    schema_version: res.meta.schema_version,
    project_digest: res.meta.project_digest,
    primary_backend: res.meta.primary_backend,
    store_epoch: res.meta.store_epoch,
    epoch_number: res.meta.epoch_number,
    next_gen_seq: res.meta.next_gen_seq,
    tracked_keys: res.generations.size,
    legacy_masks: res.masks.length,
    pending_operations: res.pendingOps.map(op => ({
      op_id: op.op_id,
      key: op.key,
      op_type: op.op_type,
      status: op.status,
    })),
    isolated_keys: [...res.isolatedKeys].sort(),
  }
}
