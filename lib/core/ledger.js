// Lightweight per-canonical-repository SQLite operation ledger in stateDir/ledger/.
// Persists store-group identity, epoch, monotonic ledger sequence, per-key generations,
// confirmed legacy masks and in-flight operation intents/receipts. Never stores note
// content, credentials or model inputs, and never writes or locks during read-only checks.
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { MemoryUnavailable } from './errors.js'
import { digestHex } from './tokens.js'

export const LEDGER_SCHEMA_VERSION = 1
export const STORE_GROUP_MARKER_SCHEMA = 1
export const PENDING_STATUSES = Object.freeze(['PREPARED', 'COMMITTED_PENDING', 'OUTCOME_UNKNOWN'])
const REQUIRED_TABLES = ['ledger_meta', 'key_generations', 'legacy_masks', 'operations']

const isBusyError = error => /SQLITE_BUSY|database is locked|database table is locked/i.test(String(error?.errstr ?? error?.message ?? ''))
const isReadOnlyError = error => /SQLITE_READONLY|SQLITE_CANTOPEN|attempt to write a readonly|readonly database|EACCES|EROFS|EPERM|ENOTDIR/i.test(String(error?.errstr ?? error?.code ?? error?.message ?? ''))
const isCorruptError = error => /SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database|malformed|disk image/i.test(String(error?.errstr ?? error?.message ?? ''))

const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync

/**
 * Platform-native canonical path without manual case folding.
 * Uses native realpath on the target when it exists, or on the deepest existing ancestor
 * joined with remaining segments so pre-creation and post-creation paths match identically.
 */
export function canonicalLocation(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return ''
  const abs = resolve(targetPath)
  try {
    return realpathNative(abs)
  } catch (error) {
    if (error?.code !== 'ENOENT') return abs
    const tail = []
    let cursor = abs
    while (true) {
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      tail.unshift(basename(cursor))
      cursor = parent
      try {
        const realAncestor = realpathNative(cursor)
        return join(realAncestor, ...tail)
      } catch (inner) {
        if (inner?.code !== 'ENOENT') return abs
      }
    }
  }
}

/** Deterministic vault project folder name (kept identical to lib/stores/note.js scopeOf). */
export function vaultScopeName(project) {
  return `${basename(project).replace(/[^\p{L}\p{N}._-]/gu, '-').slice(0, 50)}-${digestHex(project).slice(0, 12)}`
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

/**
 * External persistent store-group identity marker path located OUTSIDE stateDir/ledger.
 * Never alters SQLite schema or Markdown note files; isolates each canonical repo independently.
 */
export function storeGroupMarkerPath({ backend, storePath, canonicalProject }) {
  if (!backend || !storePath || !canonicalProject) return ''
  const loc = canonicalLocation(storePath)
  if (!loc) return ''
  const hash32 = digestHex(canonicalProject).slice(0, 32)
  if (backend === 'sqlite') {
    return `${loc}.dsh-sg.${hash32}.json`
  }
  if (backend === 'markdown') {
    return resolve(loc, 'projects', vaultScopeName(canonicalProject), '.dsh-store-group.json')
  }
  return ''
}

function isValidMarkerPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (parsed.schema !== STORE_GROUP_MARKER_SCHEMA) return false
  if (parsed.backend !== 'sqlite' && parsed.backend !== 'markdown') return false
  if (typeof parsed.store_digest !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.store_digest)) return false
  if (typeof parsed.project_digest !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.project_digest)) return false
  if (typeof parsed.store_group_id !== 'string' || !parsed.store_group_id) return false
  if (typeof parsed.ledger_id !== 'string' || !parsed.ledger_id) return false
  if (typeof parsed.ledger_hash !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.ledger_hash)) return false
  if (typeof parsed.state_dir_digest !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.state_dir_digest)) return false
  if (typeof parsed.store_epoch !== 'string' || !parsed.store_epoch) return false
  if (!Number.isSafeInteger(parsed.epoch_number) || parsed.epoch_number < 1) return false
  if (!Number.isSafeInteger(parsed.ledger_seq) || parsed.ledger_seq < 1) return false
  return true
}

/** Pure read-only marker reader: zero writes, rejects symlinks and malformed payloads. */
export function readStoreGroupMarkerReadOnly({ backend, storePath, canonicalProject }) {
  const markerPath = storeGroupMarkerPath({ backend, storePath, canonicalProject })
  if (!markerPath) return { ok: true, exists: false, path: '', data: null }
  let info
  try {
    info = lstatSync(markerPath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: true, exists: false, path: markerPath, data: null }
    }
    return { ok: false, exists: true, path: markerPath, code: 'STATE_UNREADABLE', reason: `Store-group marker stat failed (${error?.code ?? 'unknown'})` }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker is not a regular file' }
  }
  let raw
  try {
    raw = readFileSync(markerPath, 'utf8')
  } catch (error) {
    return { ok: false, exists: true, path: markerPath, code: 'STATE_UNREADABLE', reason: `Store-group marker read failed (${error?.code ?? 'unknown'})` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker is not valid JSON' }
  }
  if (!isValidMarkerPayload(parsed)) {
    return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker schema is invalid' }
  }
  return { ok: true, exists: true, path: markerPath, data: parsed }
}

/** Read one arbitrary store-group marker file path in read-only mode (used by inventory preflight). */
export function readStoreGroupMarkerFileReadOnly(markerPath) {
  if (!markerPath) return { ok: false, code: 'STATE_CORRUPT', reason: 'Empty marker path' }
  let info
  try {
    info = lstatSync(markerPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false, path: markerPath, data: null }
    return { ok: false, exists: true, path: markerPath, code: 'STATE_UNREADABLE', reason: `Store-group marker stat failed (${error?.code ?? 'unknown'})` }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker is not a regular file' }
  }
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'))
    if (!isValidMarkerPayload(parsed)) {
      return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker schema is invalid' }
    }
    return { ok: true, exists: true, path: markerPath, data: parsed }
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      return { ok: false, exists: true, path: markerPath, code: 'STATE_UNREADABLE', reason: 'Store-group marker is unreadable' }
    }
    return { ok: false, exists: true, path: markerPath, code: 'STATE_CORRUPT', reason: 'Store-group marker is corrupt' }
  }
}

function assertNoSymlinkUpTo(baseDir, targetDir) {
  const base = canonicalLocation(baseDir)
  let cursor = resolve(targetDir)
  while (cursor && cursor !== base && cursor !== dirname(cursor)) {
    try {
      const info = lstatSync(cursor)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw Object.assign(new MemoryUnavailable('Store-group directory cannot be a symbolic link', 'SYMLINK_FORBIDDEN'), { outcome: 'NOT_APPLIED' })
      }
    } catch (error) {
      if (error instanceof MemoryUnavailable) throw error
      if (error?.code !== 'ENOENT') {
        throw Object.assign(new MemoryUnavailable(`Store-group directory cannot be accessed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
      }
    }
    cursor = dirname(cursor)
  }
}

/** Atomically register or advance the external store-group marker (temp file + rename). */
export function writeStoreGroupMarkerAtomically({ backend, storePath, canonicalProject, marker }) {
  const markerPath = storeGroupMarkerPath({ backend, storePath, canonicalProject })
  if (!markerPath) {
    throw Object.assign(new MemoryUnavailable('Store-group marker path is unavailable', 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
  }
  const parent = dirname(markerPath)
  if (backend === 'markdown') {
    assertNoSymlinkUpTo(storePath, parent)
  }
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw Object.assign(new MemoryUnavailable(`Store-group marker directory is not writable (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
  }
  try {
    const existing = lstatSync(markerPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new MemoryUnavailable('Store-group marker path is not a regular file', 'STATE_CORRUPT'), { outcome: 'NOT_APPLIED' })
    }
    // Never regress an existing marker from the same store group & ledger if a concurrent writer already advanced it.
    try {
      const cur = JSON.parse(readFileSync(markerPath, 'utf8'))
      if (
        isValidMarkerPayload(cur)
        && cur.store_group_id === marker.store_group_id
        && cur.ledger_id === marker.ledger_id
        && (cur.ledger_seq > marker.ledger_seq || (cur.ledger_seq === marker.ledger_seq && cur.epoch_number >= marker.epoch_number && cur.store_epoch === marker.store_epoch))
      ) {
        return markerPath
      }
    } catch { /* overwrite invalid/partial only if verified by caller */ }
  } catch (error) {
    if (error instanceof MemoryUnavailable) throw error
    if (error?.code !== 'ENOENT') {
      throw Object.assign(new MemoryUnavailable(`Store-group marker cannot be accessed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
    }
  }
  const tmp = `${markerPath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, markerPath)
    try { chmodSync(markerPath, 0o600) } catch { /* ignore */ }
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    if (error instanceof MemoryUnavailable || error?.outcome) throw error
    throw Object.assign(new MemoryUnavailable(`Store-group marker write failed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
  }
  return markerPath
}

export function probeAnchorExists(anchorPath) {
  if (!anchorPath) return { exists: false, unreadable: false }
  try {
    const info = lstatSync(anchorPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      return { exists: true, unreadable: false, corrupt: true }
    }
    return { exists: true, unreadable: false, corrupt: false }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, unreadable: false, corrupt: false }
    }
    return { exists: true, unreadable: true, corrupt: false, code: error?.code ?? 'unknown' }
  }
}

export function readAnchorReadOnly(anchorPath) {
  const probe = probeAnchorExists(anchorPath)
  if (!probe.exists) return { ok: true, exists: false, data: null }
  if (probe.unreadable) return { ok: false, exists: true, code: 'LEDGER_UNREADABLE', reason: 'Ledger anchor is unreadable' }
  if (probe.corrupt) return { ok: false, exists: true, code: 'LEDGER_CORRUPT', reason: 'Ledger anchor is not a regular file' }
  try {
    const parsed = JSON.parse(readFileSync(anchorPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.project_digest !== 'string' || typeof parsed.primary_backend !== 'string' || typeof parsed.primary_store_digest !== 'string') {
      return { ok: false, exists: true, code: 'LEDGER_CORRUPT', reason: 'Ledger anchor schema is invalid' }
    }
    return { ok: true, exists: true, data: parsed }
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      return { ok: false, exists: true, code: 'LEDGER_UNREADABLE', reason: 'Ledger anchor is unreadable' }
    }
    return { ok: false, exists: true, code: 'LEDGER_CORRUPT', reason: 'Ledger anchor is corrupt' }
  }
}

function writeAnchorAtomically(anchorPath, payload) {
  if (!anchorPath) return
  try {
    const existing = lstatSync(anchorPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(new MemoryUnavailable('Operation ledger anchor is not a regular file', 'LEDGER_CORRUPT'), { outcome: 'NOT_APPLIED' })
    }
    // Refresh anchor payload if store_group_id/ledger_id were newly backfilled.
    const tmpUpdate = `${anchorPath}.${randomUUID()}.tmp`
    try {
      const cur = JSON.parse(readFileSync(anchorPath, 'utf8'))
      if (cur && cur.store_group_id === payload.store_group_id && cur.ledger_id === payload.ledger_id) return
      writeFileSync(tmpUpdate, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpUpdate, anchorPath)
      return
    } catch {
      try { unlinkSync(tmpUpdate) } catch { /* ignore */ }
      return
    }
  } catch (error) {
    if (error instanceof MemoryUnavailable) throw error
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
      store_group_id TEXT,
      ledger_id TEXT,
      ledger_seq INTEGER NOT NULL DEFAULT 1,
      state_dir_digest TEXT,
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

function ensureLedgerMetaColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(ledger_meta)').all().map(col => col.name))
  const additions = [
    ['store_group_id', 'TEXT'],
    ['ledger_id', 'TEXT'],
    ['ledger_seq', 'INTEGER NOT NULL DEFAULT 1'],
    ['state_dir_digest', 'TEXT'],
  ]
  for (const [name, type] of additions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ledger_meta ADD COLUMN ${name} ${type}`)
    }
  }
}

function ensureOperationsColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(operations)').all().map(col => col.name))
  const additions = [
    ['source_session', 'TEXT'],
    ['target_pre_revision', 'INTEGER'],
    ['target_pre_content_digest', 'TEXT'],
    ['source_rel_path', 'TEXT'],
    ['target_rel_path', 'TEXT'],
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
          code: anchor.unreadable ? 'LEDGER_UNREADABLE' : anchor.corrupt ? 'LEDGER_CORRUPT' : 'LEDGER_MISSING',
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

/** Read all operations (for snapshot verification of recoverable trash/history slots). Zero writes. */
export function listLedgerRecoverableSlotsReadOnly(ledgerPath, busyTimeoutMs = 3000) {
  if (!ledgerPath) return { ok: true, trashSlots: [], historySlots: [] }
  let db = null
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`)
    const rows = db.prepare('SELECT op_id, status, trash_slot, history_slot FROM operations WHERE trash_slot IS NOT NULL OR history_slot IS NOT NULL').all()
    const trashSlots = []
    const historySlots = []
    for (const row of rows) {
      if (row.trash_slot) trashSlots.push({ op_id: row.op_id, status: row.status, slot: row.trash_slot })
      if (row.history_slot) historySlots.push({ op_id: row.op_id, status: row.status, slot: row.history_slot })
    }
    return { ok: true, trashSlots, historySlots }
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
          code: anchor.unreadable ? 'LEDGER_UNREADABLE' : anchor.corrupt ? 'LEDGER_CORRUPT' : 'LEDGER_MISSING',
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

function makeTxHandle(db, { created = false } = {}) {
  let seqBumped = false
  return {
    created,

    getMeta() {
      return db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
    },

    bumpLedgerSeq() {
      if (seqBumped) return db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
      const meta = db.prepare('SELECT ledger_seq FROM ledger_meta WHERE id = 1').get()
      const nextSeq = (Number.isSafeInteger(meta?.ledger_seq) ? meta.ledger_seq : 1) + 1
      const now = Date.now()
      db.prepare('UPDATE ledger_meta SET ledger_seq = ?, updated_at = ? WHERE id = 1').run(nextSeq, now)
      seqBumped = true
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
      const meta = db.prepare('SELECT epoch_number, ledger_seq FROM ledger_meta WHERE id = 1').get()
      const nextEpochNumber = meta.epoch_number + 1
      const nextEpochId = `ep_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const nextSeq = (Number.isSafeInteger(meta.ledger_seq) ? meta.ledger_seq : 1) + 1
      const now = Date.now()
      db.prepare('UPDATE ledger_meta SET store_epoch = ?, epoch_number = ?, ledger_seq = ?, updated_at = ? WHERE id = 1')
        .run(nextEpochId, nextEpochNumber, nextSeq, now)
      seqBumped = true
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
          source_backend, source_slot_digest, source_is_legacy, source_generation, source_revision, source_content_digest, source_rowid, source_token_digest, source_session, source_rel_path,
          target_backend, target_slot_digest, target_generation, target_revision, target_updated_at, target_content_digest, target_fts_digest, target_pre_revision, target_pre_content_digest, target_rel_path,
          temp_slot, trash_slot, history_slot, mask_targets_json,
          result_code, result_json, error_code, created_at, updated_at
        ) VALUES(
          ?, ?, ?, 'PREPARED', ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          NULL, NULL, NULL, ?, ?
        )
      `).run(
        op.opId, op.key, op.opType, op.requestDigest,
        op.sourceBackend ?? null, op.sourceSlotDigest ?? null, op.sourceIsLegacy ? 1 : 0, op.sourceGeneration ?? null,
        op.sourceRevision ?? null, op.sourceContentDigest ?? null, op.sourceRowId ?? null, op.sourceTokenDigest ?? null, op.sourceSession ?? null, op.sourceRelPath ?? null,
        op.targetBackend ?? null, op.targetSlotDigest ?? null, op.targetGeneration ?? null,
        op.targetRevision ?? null, op.targetUpdatedAt ?? null, op.targetContentDigest ?? null, op.targetFtsDigest ?? null,
        op.targetPreRevision ?? null, op.targetPreContentDigest ?? null, op.targetRelPath ?? null,
        op.tempSlot ?? null, op.trashSlot ?? null, op.historySlot ?? null,
        op.maskTargets ? JSON.stringify(op.maskTargets) : null,
        now, now,
      )
      return db.prepare('SELECT * FROM operations WHERE op_id = ?').get(op.opId)
    },

    insertCommittedOp(op) {
      const now = Date.now()
      db.prepare(`
        INSERT INTO operations(
          op_id, key, op_type, status, request_digest,
          source_backend, source_slot_digest, source_is_legacy, source_generation, source_revision, source_content_digest, source_rowid, source_token_digest, source_session, source_rel_path,
          target_backend, target_slot_digest, target_generation, target_revision, target_updated_at, target_content_digest, target_fts_digest, target_pre_revision, target_pre_content_digest, target_rel_path,
          temp_slot, trash_slot, history_slot, mask_targets_json,
          result_code, result_json, error_code, created_at, updated_at
        ) VALUES(
          ?, ?, ?, 'COMMITTED', ?,
          ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
          ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL,
          NULL, NULL, NULL, NULL,
          'COMMITTED', ?, NULL, ?, ?
        )
      `).run(
        op.opId, op.key, op.opType, op.requestDigest,
        op.sourceBackend ?? null, op.sourceSlotDigest ?? null,
        op.targetBackend ?? null, op.targetSlotDigest ?? null, now,
        op.resultObj ? JSON.stringify(op.resultObj) : null,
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
      if (status === 'COMMITTED' || status === 'COMMITTED_PENDING') {
        this.bumpLedgerSeq()
      }
      return db.prepare('SELECT * FROM operations WHERE op_id = ?').get(opId)
    },
  }
}

/**
 * Run one serialized SQLite `BEGIN IMMEDIATE` transaction against the per-repo ledger.
 * Lock acquisition order is always: in-process queue -> ledger BEGIN IMMEDIATE -> backend.
 * If `requireExisting` is true, refuses to create a fresh ledger when missing.
 * When `storePath` and `canonicalProject` are supplied, verifies and atomically syncs the
 * external store-group marker outside stateDir before managed writes can proceed.
 */
export async function withLedgerWriteTransaction({
  ledgerPath,
  projectDigest,
  primaryBackend,
  primaryStoreDigest,
  storePath = '',
  canonicalProject = '',
  stateDir = '',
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
    const effectiveStateDir = stateDir || resolve(dirname(ledgerPath), '..')
    const stateDirDigest = digestHex(canonicalLocation(effectiveStateDir))
    const anchorPath = ledgerAnchorPathFromLedger(ledgerPath)
    const hasMarkerBinding = Boolean(storePath && canonicalProject && primaryBackend)

    // Pre-check external store-group marker BEFORE opening or creating any ledger file.
    const preMarker = hasMarkerBinding
      ? readStoreGroupMarkerReadOnly({ backend: primaryBackend, storePath, canonicalProject })
      : { ok: true, exists: false, data: null }
    if (!preMarker.ok) {
      throw Object.assign(new MemoryUnavailable(preMarker.reason, preMarker.code), { outcome: 'NOT_APPLIED' })
    }
    if (preMarker.exists) {
      if (
        preMarker.data.store_digest !== primaryStoreDigest
        || preMarker.data.backend !== primaryBackend
        || preMarker.data.project_digest !== projectDigest
      ) {
        throw Object.assign(
          new MemoryUnavailable('Store-group marker identity does not match configured store or canonical repository', 'STATE_IDENTITY_MISMATCH'),
          { outcome: 'NOT_APPLIED' },
        )
      }
    }

    let existed = false
    let newlyCreated = false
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
        if (anchor.exists) {
          const code = anchor.unreadable ? 'LEDGER_UNWRITABLE' : anchor.corrupt ? 'LEDGER_CORRUPT' : 'LEDGER_MISSING'
          throw Object.assign(
            new MemoryUnavailable('Operation ledger is missing while repository ledger anchor exists; restore stateDir', code),
            { outcome: 'NOT_APPLIED' },
          )
        }
        if (preMarker.exists) {
          throw Object.assign(
            new MemoryUnavailable('Managed store requires its paired operation ledger; restore stateDir before writing', 'STATE_REQUIRED'),
            { outcome: 'NOT_APPLIED' },
          )
        }
        if (requireExisting) {
          throw Object.assign(
            new MemoryUnavailable('Operation ledger is missing; cannot proceed without an existing managed ledger', 'LEDGER_MISSING'),
            { outcome: 'NOT_APPLIED' },
          )
        }
      } else {
        throw Object.assign(new MemoryUnavailable(`Operation ledger cannot be accessed (${error?.code ?? 'unknown'})`, 'LEDGER_UNWRITABLE'), { outcome: 'NOT_APPLIED' })
      }
    }

    if (preMarker.exists && preMarker.data.state_dir_digest !== stateDirDigest) {
      throw Object.assign(
        new MemoryUnavailable('Store-group marker is bound to a different state directory; restore matching stateDir', 'STATE_IDENTITY_MISMATCH'),
        { outcome: 'NOT_APPLIED' },
      )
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
          INSERT INTO ledger_meta(
            id, schema_version, project_digest, primary_backend, primary_store_digest,
            store_epoch, epoch_number, next_gen_seq, store_group_id, ledger_id, ledger_seq, state_dir_digest,
            created_at, updated_at
          ) VALUES(1, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, 0, ?, ?, ?)
        `).run(
          LEDGER_SCHEMA_VERSION, projectDigest, primaryBackend, primaryStoreDigest,
          epochId, initialEpochNumber, stateDirDigest, now, now,
        )
        initDb.close()
        initDb = null
        try {
          linkSync(initTmp, ledgerPath)
          newlyCreated = true
        } catch (linkError) {
          if (linkError?.code === 'EEXIST') {
            newlyCreated = false
          } else if (linkError?.code === 'EXDEV' || linkError?.code === 'EPERM' || linkError?.code === 'ENOTSUP' || linkError?.code === 'EOPNOTSUPP') {
            let alreadyExists = false
            try { lstatSync(ledgerPath); alreadyExists = true } catch { alreadyExists = false }
            if (!alreadyExists) {
              renameSync(initTmp, ledgerPath)
              newlyCreated = true
            }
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
    let committedMeta = null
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
      ensureLedgerMetaColumns(db)
      ensureOperationsColumns(db)

      let meta = db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()

      // Enforce marker <-> ledger binding inside the serialized transaction!
      if (hasMarkerBinding) {
        const liveMarker = readStoreGroupMarkerReadOnly({ backend: primaryBackend, storePath, canonicalProject })
        if (!liveMarker.ok) {
          throw Object.assign(new MemoryUnavailable(liveMarker.reason, liveMarker.code), { outcome: 'NOT_APPLIED' })
        }
        if (liveMarker.exists) {
          const m = liveMarker.data
          const ledgerSeq = Number.isSafeInteger(meta.ledger_seq) ? meta.ledger_seq : 1
          if (
            (meta.store_group_id && m.store_group_id !== meta.store_group_id)
            || (meta.ledger_id && m.ledger_id !== meta.ledger_id)
            || !meta.store_group_id
            || m.store_digest !== meta.primary_store_digest
            || m.project_digest !== meta.project_digest
            || m.state_dir_digest !== stateDirDigest
            || meta.epoch_number < m.epoch_number
            || ledgerSeq < m.ledger_seq
            || ledgerSeq > m.ledger_seq + 1
            || (meta.epoch_number === m.epoch_number && m.store_epoch !== meta.store_epoch)
          ) {
            throw Object.assign(
              new MemoryUnavailable('Store-group marker and operation ledger do not match the same store era or group', 'STATE_IDENTITY_MISMATCH'),
              { outcome: 'NOT_APPLIED' },
            )
          }
        } else if (meta.store_group_id) {
          throw Object.assign(
            new MemoryUnavailable('Store-group marker is missing for an already-managed ledger; refusing write', 'STATE_IDENTITY_MISMATCH'),
            { outcome: 'NOT_APPLIED' },
          )
        }
      }

      const tx = makeTxHandle(db, { created: newlyCreated || !meta.store_group_id })
      const outcome = await operation(tx)

      // Assign store-group identity ONLY once the transaction body succeeds (before COMMIT),
      // so failed pre-write rejections on a brand-new repo never leave an unregistered managed ledger.
      committedMeta = db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
      let initialRegistration = false
      if (!committedMeta.store_group_id || !committedMeta.ledger_id || !committedMeta.state_dir_digest || committedMeta.ledger_seq < 1) {
        const sgId = committedMeta.store_group_id || `sg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const lgId = committedMeta.ledger_id || `lg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const seq = Number.isSafeInteger(committedMeta.ledger_seq) && committedMeta.ledger_seq >= 1 ? committedMeta.ledger_seq : 1
        db.prepare('UPDATE ledger_meta SET store_group_id = ?, ledger_id = ?, ledger_seq = ?, state_dir_digest = ? WHERE id = 1')
          .run(sgId, lgId, seq, stateDirDigest)
        committedMeta = db.prepare('SELECT * FROM ledger_meta WHERE id = 1').get()
        initialRegistration = true
      }

      const markerPayload = {
        schema: STORE_GROUP_MARKER_SCHEMA,
        backend: primaryBackend,
        store_digest: committedMeta.primary_store_digest,
        project_digest: committedMeta.project_digest,
        store_group_id: committedMeta.store_group_id,
        ledger_id: committedMeta.ledger_id,
        ledger_hash: committedMeta.project_digest.slice(0, 32),
        state_dir_digest: stateDirDigest,
        store_epoch: committedMeta.store_epoch,
        epoch_number: committedMeta.epoch_number,
        ledger_seq: Number.isSafeInteger(committedMeta.ledger_seq) ? committedMeta.ledger_seq : 1,
        updated_at: committedMeta.updated_at,
      }

      writeAnchorAtomically(anchorPath, {
        schema: 1,
        project_digest: committedMeta.project_digest,
        primary_backend: committedMeta.primary_backend,
        primary_store_digest: committedMeta.primary_store_digest,
        store_group_id: committedMeta.store_group_id,
        ledger_id: committedMeta.ledger_id,
        created_at: committedMeta.created_at,
      })

      // Register external store-group marker inside BEGIN IMMEDIATE on initial registration so
      // no concurrent process can observe a committed store_group_id before the marker exists.
      if (hasMarkerBinding && initialRegistration) {
        writeStoreGroupMarkerAtomically({
          backend: primaryBackend,
          storePath,
          canonicalProject,
          marker: markerPayload,
        })
      }

      db.exec('COMMIT')
      committed = true

      // Advance external store-group marker monotonically right after ledger COMMIT so marker
      // never outruns the ledger and is always synced before TX 2 can publish to backend data.
      if (hasMarkerBinding && !initialRegistration && committedMeta) {
        writeStoreGroupMarkerAtomically({
          backend: primaryBackend,
          storePath,
          canonicalProject,
          marker: markerPayload,
        })
      }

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
 * Transactional, idempotent store-epoch refresh on an already-managed repository ledger.
 * Refuses missing/unmanaged/mismatched ledgers and pending operations (never fabricates a ledger).
 * Commits the epoch advance and operation receipt inside one SQLite BEGIN IMMEDIATE transaction.
 */
export async function refreshEpochTransaction({
  ledgerPath,
  projectDigest,
  primaryBackend,
  primaryStoreDigest,
  storePath = '',
  canonicalProject = '',
  stateDir = '',
  operationId = null,
  busyTimeoutMs = 5000,
  signal = null,
  queue = null,
  onPhase = null,
}) {
  let cleanOpId = null
  if (operationId !== null && operationId !== undefined) {
    if (typeof operationId !== 'string' || !/^[A-Za-z0-9._-]{8,128}$/.test(operationId.trim())) {
      throw Object.assign(
        new Error('operation_id must be 8-128 characters of ASCII letters, digits, dot, underscore or hyphen'),
        { code: 'INVALID_ARGUMENT', outcome: 'NOT_APPLIED' },
      )
    }
    cleanOpId = operationId.trim()
  }
  const requestDigest = digestHex(JSON.stringify(['refresh_epoch', projectDigest, primaryBackend, primaryStoreDigest]))

  const receipt = await withLedgerWriteTransaction({
    ledgerPath,
    projectDigest,
    primaryBackend,
    primaryStoreDigest,
    storePath,
    canonicalProject,
    stateDir,
    busyTimeoutMs,
    requireExisting: true,
    signal,
    queue,
  }, async tx => {
    const curMeta = tx.getMeta()
    if (tx.created || !curMeta.store_group_id || !Number.isSafeInteger(curMeta.ledger_seq) || curMeta.ledger_seq < 1) {
      throw Object.assign(
        new MemoryUnavailable('Store ledger is not initialized as a managed store; refusing epoch refresh', 'STATE_REQUIRED'),
        { outcome: 'NOT_APPLIED' },
      )
    }

    if (cleanOpId) {
      const existingOp = tx.getOperation(cleanOpId)
      if (existingOp) {
        if (existingOp.op_type !== 'refresh_epoch' || existingOp.request_digest !== requestDigest) {
          throw Object.assign(
            new Error('operation_id already registered for a different operation, project or store binding'),
            { code: 'OPERATION_CONFLICT', outcome: 'NOT_APPLIED' },
          )
        }
        let stored = {}
        try { stored = existingOp.result_json ? JSON.parse(existingOp.result_json) : {} } catch { stored = {} }
        return {
          operation_id: existingOp.op_id,
          outcome: 'COMMITTED',
          refreshed: false,
          idempotent_replay: true,
          status_message: 'Previously committed; epoch was not refreshed again',
          project_digest: projectDigest.slice(0, 16),
          primary_backend: curMeta.primary_backend,
          previous_store_epoch: stored.previous_store_epoch ?? null,
          previous_epoch_number: stored.previous_epoch_number ?? null,
          receipt_store_epoch: stored.store_epoch ?? curMeta.store_epoch,
          receipt_epoch_number: stored.epoch_number ?? curMeta.epoch_number,
          store_epoch: stored.store_epoch ?? curMeta.store_epoch,
          epoch_number: stored.epoch_number ?? curMeta.epoch_number,
          current_store_epoch: curMeta.store_epoch,
          current_epoch_number: curMeta.epoch_number,
          ledger_created: false,
        }
      }
    }

    const pending = tx.getPendingOps()
    if (pending.length > 0) {
      throw Object.assign(
        new Error('Cannot refresh store epoch while pending operations exist; reconcile them first'),
        { code: 'OPERATION_PENDING', outcome: 'NOT_APPLIED' },
      )
    }

    if (typeof onPhase === 'function') {
      await onPhase('before-epoch-commit', { operationId: cleanOpId, epochNumber: curMeta.epoch_number })
    }

    const opId = cleanOpId || `epref_${randomUUID().replace(/-/g, '')}`
    const next = tx.bumpEpoch()
    const result = {
      operation_id: opId,
      outcome: 'COMMITTED',
      refreshed: true,
      idempotent_replay: false,
      status_message: 'Store epoch refreshed',
      project_digest: projectDigest.slice(0, 16),
      primary_backend: next.primary_backend,
      previous_store_epoch: curMeta.store_epoch,
      previous_epoch_number: curMeta.epoch_number,
      receipt_store_epoch: next.store_epoch,
      receipt_epoch_number: next.epoch_number,
      store_epoch: next.store_epoch,
      epoch_number: next.epoch_number,
      current_store_epoch: next.store_epoch,
      current_epoch_number: next.epoch_number,
      ledger_created: false,
    }
    tx.insertCommittedOp({
      opId,
      key: '__store_epoch__',
      opType: 'refresh_epoch',
      requestDigest,
      sourceBackend: primaryBackend,
      sourceSlotDigest: primaryStoreDigest,
      targetBackend: primaryBackend,
      targetSlotDigest: primaryStoreDigest,
      resultObj: result,
    })
    return result
  })

  if (typeof onPhase === 'function') {
    await onPhase('after-epoch-commit', { operationId: receipt.operation_id, epochNumber: receipt.epoch_number })
  }
  return receipt
}

/**
 * Standalone read-only summary of one ledger file (for scripts/migrate.mjs).
 * Never creates files, directories or locks.
 */
export function inspectLedgerFileSummary(ledgerPath, { projectDigest = '', primaryBackend = '', primaryStoreDigest = '' } = {}) {
  const res = inspectLedgerReadOnly({ ledgerPath, projectDigest, primaryBackend, primaryStoreDigest })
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
    primary_store_digest: res.meta.primary_store_digest,
    store_group_id: res.meta.store_group_id ?? null,
    ledger_id: res.meta.ledger_id ?? null,
    ledger_seq: Number.isSafeInteger(res.meta.ledger_seq) ? res.meta.ledger_seq : 1,
    state_dir_digest: res.meta.state_dir_digest ?? null,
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
