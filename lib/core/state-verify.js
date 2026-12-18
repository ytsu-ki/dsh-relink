// Shared read-only identity, pairing, restore-preflight and verifiable snapshot verification.
// Used by BOTH MemoryService (runtime startup/read/write gates) and scripts/migrate.mjs so
// preflight and startup enforce identical semantics. Never creates files, dirs or locks on read.
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { digestHex } from './tokens.js'
import {
  canonicalLocation,
  inspectLedgerReadOnly,
  ledgerAnchorPath,
  ledgerFilePath,
  listLedgerRecoverableSlotsReadOnly,
  readAnchorReadOnly,
  readStoreGroupMarkerReadOnly,
  vaultScopeName,
} from './ledger.js'

export const SNAPSHOT_SCHEMA_VERSION = 1

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function readRegularFileDigestSync(filePath) {
  let info
  try {
    info = lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: false, missing: true, code: 'ENOENT' }
    }
    return { ok: false, missing: false, code: error?.code || 'UNREADABLE' }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, missing: false, code: 'NOT_REGULAR_FILE' }
  }
  try {
    const buf = readFileSync(filePath)
    return { ok: true, bytes: buf.length, sha256: sha256Buffer(buf) }
  } catch (error) {
    return { ok: false, missing: false, code: error?.code || 'UNREADABLE' }
  }
}

function readTombstoneReadOnlySync(stateDir, canonicalProject) {
  if (!stateDir || !canonicalProject) return { ok: true, exists: false, data: null, path: '' }
  const hash32 = digestHex(canonicalProject).slice(0, 32)
  const filePath = resolve(stateDir, 'legacy-worktree', `${hash32}.json`)
  let info
  try {
    info = lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: true, exists: false, data: null, path: filePath }
    }
    return { ok: false, exists: true, code: 'LEGACY_STATE_UNREADABLE', reason: 'Legacy tombstone file cannot be stat-checked', path: filePath }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, exists: true, code: 'LEGACY_STATE_CORRUPT', reason: 'Legacy tombstone path is not a regular file', path: filePath }
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const valid = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.superseded && typeof parsed.superseded === 'object' && !Array.isArray(parsed.superseded)
      && Object.values(parsed.superseded).every(v => Array.isArray(v) && v.every(item => typeof item === 'string'))
    if (!valid) {
      return { ok: false, exists: true, code: 'LEGACY_STATE_CORRUPT', reason: 'Legacy tombstone JSON schema is invalid', path: filePath }
    }
    return { ok: true, exists: true, data: parsed, path: filePath }
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      return { ok: false, exists: true, code: 'LEGACY_STATE_UNREADABLE', reason: 'Legacy tombstone file is unreadable', path: filePath }
    }
    return { ok: false, exists: true, code: 'LEGACY_STATE_CORRUPT', reason: 'Legacy tombstone JSON is corrupt', path: filePath }
  }
}

function hasActiveSqliteJournal(sqlitePath) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try {
      const info = lstatSync(`${sqlitePath}${suffix}`)
      if (info.size > 0 || suffix === '-journal') return suffix
    } catch { /* absent */ }
  }
  return null
}

function checkSqliteReadOnlyHealth(dbPath, { integrityCheck = false } = {}) {
  let info
  try {
    info = lstatSync(dbPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false }
    return { ok: false, exists: true, code: 'DATABASE_UNAVAILABLE', reason: 'SQLite database cannot be stat-checked' }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, exists: true, code: 'DATABASE_CORRUPT', reason: 'SQLite database path is not a regular file' }
  }
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout=3000;')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version > 1) {
      return { ok: false, exists: true, code: 'DATABASE_UNSUPPORTED_VERSION', reason: `Unsupported database user_version ${version}` }
    }
    const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('memories', 'memory_fts')").get().n
    if (tables !== 2) {
      return { ok: false, exists: true, code: 'DATABASE_CORRUPT', reason: 'SQLite database schema is incomplete' }
    }
    if (integrityCheck) {
      const check = db.prepare('PRAGMA integrity_check(1)').get()
      const val = check ? Object.values(check)[0] : null
      if (val !== 'ok') {
        return { ok: false, exists: true, code: 'DATABASE_CORRUPT', reason: 'SQLite integrity_check failed' }
      }
    }
    const total = db.prepare('SELECT count(*) AS n FROM memories').get().n
    return { ok: true, exists: true, user_version: version, records: total }
  } catch {
    return { ok: false, exists: true, code: 'DATABASE_CORRUPT', reason: 'SQLite database cannot be opened or is corrupt' }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function checkVaultRootExistsSync(vaultPath) {
  if (!vaultPath) return { ok: false, exists: false, code: 'VAULT_MISSING', reason: 'Vault path is not configured' }
  try {
    const st = statSync(vaultPath)
    if (!st.isDirectory()) return { ok: false, exists: true, code: 'VAULT_MISSING', reason: 'Configured Markdown vault root is not a directory' }
    return { ok: true, exists: true }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: false, exists: false, code: 'VAULT_MISSING', reason: 'Configured Markdown vault root is missing' }
    }
    return { ok: false, exists: true, code: 'VAULT_UNREADABLE', reason: 'Configured Markdown vault root is unreadable' }
  }
}

function checkVaultReadOnlyHealth(vaultPath) {
  const rootCheck = checkVaultRootExistsSync(vaultPath)
  if (!rootCheck.ok) return rootCheck
  const projectsDir = join(vaultPath, 'projects')
  try {
    const pInfo = lstatSync(projectsDir)
    if (pInfo.isSymbolicLink() || !pInfo.isDirectory()) {
      return { ok: false, exists: true, code: 'SYMLINK_FORBIDDEN', reason: 'Vault projects directory is invalid or a symlink' }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { ok: false, exists: true, code: 'VAULT_UNREADABLE', reason: 'Vault projects directory is unreadable' }
    }
  }
  return { ok: true, exists: true }
}

/**
 * Single source of truth for managed-state identity and pairing verification.
 * Fast O(1) checks suitable for BOTH normal startup/read/write gates AND restore preflight.
 * Zero files, directories or locks are ever created.
 */
export function verifyManagedStateReadOnly({
  canonicalProject,
  primaryBackend,
  primaryStorePath,
  stateDir,
  strictEra = false,
  requireManaged = false,
  requireHealthyStore = false,
  busyTimeoutMs = 3000,
}) {
  if (!canonicalProject || !primaryBackend || !primaryStorePath) {
    return { ok: false, code: 'STATE_IDENTITY_MISMATCH', reason: 'Canonical project, backend and store path are required', blockers: ['invalid_identity_inputs'] }
  }
  const projectDigest = digestHex(canonicalProject)
  const hash32 = projectDigest.slice(0, 32)
  const canonStore = canonicalLocation(primaryStorePath)
  const primaryStoreDigest = digestHex(canonStore)
  const canonStateDir = stateDir ? canonicalLocation(stateDir) : ''
  const stateDirDigest = canonStateDir ? digestHex(canonStateDir) : ''
  const lp = stateDir ? ledgerFilePath(stateDir, canonicalProject) : ''
  const ap = stateDir ? ledgerAnchorPath(stateDir, canonicalProject) : ''
  const safeScopeId = `${primaryBackend}:${hash32.slice(0, 12)}`

  // 1. Check vault root availability (so a moved/missing vault reports VAULT_MISSING rather than missing marker)
  //    and full store health when requested in preflight mode.
  if (primaryBackend === 'markdown') {
    const vaultCheck = requireHealthyStore ? checkVaultReadOnlyHealth(canonStore) : checkVaultRootExistsSync(canonStore)
    if (!vaultCheck.ok) {
      return {
        ok: false,
        code: vaultCheck.code,
        reason: vaultCheck.reason,
        blockers: [`store_unhealthy:${safeScopeId}:${vaultCheck.code}`],
      }
    }
  } else if (requireHealthyStore) {
    const storeCheck = checkSqliteReadOnlyHealth(canonStore, { integrityCheck: strictEra })
    if (!storeCheck.ok) {
      return {
        ok: false,
        code: storeCheck.code,
        reason: storeCheck.reason,
        blockers: [`store_unhealthy:${safeScopeId}:${storeCheck.code}`],
      }
    }
  }

  // 2. Inspect external store-group marker (located OUTSIDE stateDir).
  const marker = readStoreGroupMarkerReadOnly({ backend: primaryBackend, storePath: canonStore, canonicalProject })
  if (!marker.ok) {
    return {
      ok: false,
      code: marker.code,
      reason: marker.reason,
      blockers: [`store_group_marker_error:${safeScopeId}:${marker.code}`],
    }
  }
  if (marker.exists) {
    const m = marker.data
    if (m.store_digest !== primaryStoreDigest || m.backend !== primaryBackend || m.project_digest !== projectDigest) {
      return {
        ok: false,
        code: 'STATE_IDENTITY_MISMATCH',
        reason: 'External store-group marker does not match configured canonical repository, backend or store location',
        blockers: [`store_group_identity_mismatch:${safeScopeId}`],
      }
    }
  }

  // 3. Check stateDir accessibility when strict/managed.
  let stateDirExists = false
  if (stateDir) {
    try {
      const sInfo = lstatSync(stateDir)
      if (sInfo.isDirectory() || (sInfo.isSymbolicLink() && statSync(stateDir).isDirectory())) {
        stateDirExists = true
      } else if (marker.exists || requireManaged) {
        return {
          ok: false,
          code: 'STATE_REQUIRED',
          reason: 'State directory path is not a directory',
          blockers: [`state_dir_not_directory:${safeScopeId}`],
        }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        stateDirExists = false
      } else {
        return {
          ok: false,
          code: 'LEDGER_UNREADABLE',
          reason: `State directory cannot be accessed (${error?.code ?? 'unknown'})`,
          blockers: [`state_dir_unreadable:${safeScopeId}:${error?.code ?? 'unknown'}`],
        }
      }
    }
  }

  // 4. Inspect ledger & anchor via read-only SQLite check.
  const ledger = inspectLedgerReadOnly({
    ledgerPath: lp,
    projectDigest,
    primaryBackend,
    primaryStoreDigest,
    busyTimeoutMs,
  })
  if (!ledger.ok) {
    return {
      ok: false,
      code: ledger.code,
      reason: ledger.reason,
      blockers: [`ledger_error:${safeScopeId}:${ledger.code}`],
    }
  }
  if (ledger.degraded && (marker.exists || requireManaged)) {
    return {
      ok: false,
      code: 'STATE_REQUIRED',
      reason: 'Managed store requires an accessible state directory and operation ledger',
      blockers: [`state_dir_unavailable:${safeScopeId}`],
    }
  }

  // Verify anchor schema & binding if anchor file exists alongside ledger.
  if (ap && !ledger.missing) {
    const anchor = readAnchorReadOnly(ap)
    if (!anchor.ok) {
      return {
        ok: false,
        code: anchor.code,
        reason: anchor.reason,
        blockers: [`ledger_anchor_error:${safeScopeId}:${anchor.code}`],
      }
    }
    if (anchor.exists) {
      const a = anchor.data
      if (
        a.project_digest !== projectDigest
        || a.primary_backend !== primaryBackend
        || a.primary_store_digest !== primaryStoreDigest
        || (a.store_group_id && ledger.meta.store_group_id && a.store_group_id !== ledger.meta.store_group_id)
        || (a.ledger_id && ledger.meta.ledger_id && a.ledger_id !== ledger.meta.ledger_id)
      ) {
        return {
          ok: false,
          code: 'STATE_IDENTITY_MISMATCH',
          reason: 'Ledger anchor does not match operation ledger identity',
          blockers: [`ledger_anchor_mismatch:${safeScopeId}`],
        }
      }
    }
  }

  // 5. Cross-check external store-group marker against ledger (detects missing stateDir, empty stateDir,
  //    stale-era ledger at same path, split-brain backups, and mismatched state directories).
  if (marker.exists && ledger.missing) {
    return {
      ok: false,
      code: 'STATE_REQUIRED',
      reason: 'Managed store requires its paired operation ledger; restore the matching stateDir before reading or writing',
      blockers: [`ledger_missing_for_store_group:${safeScopeId}`],
    }
  }
  if (!marker.exists && !ledger.missing && ledger.meta?.store_group_id) {
    return {
      ok: false,
      code: 'STATE_IDENTITY_MISMATCH',
      reason: 'Operation ledger references a store-group marker that is missing from the configured store',
      blockers: [`store_group_marker_missing:${safeScopeId}`],
    }
  }
  if (marker.exists && !ledger.missing) {
    const m = marker.data
    const meta = ledger.meta
    const ledgerSeq = Number.isSafeInteger(meta.ledger_seq) ? meta.ledger_seq : 1
    if (
      (meta.store_group_id && m.store_group_id !== meta.store_group_id)
      || (meta.ledger_id && m.ledger_id !== meta.ledger_id)
      || (stateDirDigest && m.state_dir_digest !== stateDirDigest)
      || (meta.state_dir_digest && stateDirDigest && meta.state_dir_digest !== stateDirDigest)
    ) {
      return {
        ok: false,
        code: 'STATE_IDENTITY_MISMATCH',
        reason: 'Store-group marker, state directory and operation ledger belong to different store groups',
        blockers: [`store_group_binding_mismatch:${safeScopeId}`],
      }
    }
    const eraStale = meta.epoch_number < m.epoch_number
      || ledgerSeq < m.ledger_seq
      || (meta.epoch_number === m.epoch_number && m.store_epoch !== meta.store_epoch)
    const eraDiverged = strictEra
      ? (ledgerSeq !== m.ledger_seq || meta.epoch_number !== m.epoch_number || meta.store_epoch !== m.store_epoch)
      : (ledgerSeq > m.ledger_seq + 1 || meta.epoch_number > m.epoch_number + 1)
    if (eraStale || eraDiverged) {
      return {
        ok: false,
        code: 'STATE_IDENTITY_MISMATCH',
        reason: 'Operation ledger era does not match the store-group marker era (stale or mismatched backup)',
        blockers: [`store_group_era_mismatch:${safeScopeId}`],
      }
    }
  }

  // 6. If strict restore verification is requested, absence of ALL binding evidence cannot prove restore validity.
  if (requireManaged && !marker.exists && ledger.missing) {
    return {
      ok: false,
      code: stateDirExists ? 'RESTORE_UNVERIFIED' : 'STATE_REQUIRED',
      reason: stateDirExists
        ? 'No managed operation ledger, store-group marker or verified backup manifest found for this repository'
        : 'State directory is missing; restore cannot be verified',
      blockers: [stateDirExists ? `restore_unverified:${safeScopeId}` : `state_dir_missing:${safeScopeId}`],
    }
  }

  // 7. Check Beta 1 v1 tombstone readability when stateDir exists (strict preflight catches corrupt tombstones).
  const tombstone = stateDirExists ? readTombstoneReadOnlySync(stateDir, canonicalProject) : { ok: true, exists: false, data: null, path: '' }
  if (!tombstone.ok && (strictEra || requireManaged)) {
    return {
      ok: false,
      code: tombstone.code,
      reason: tombstone.reason,
      blockers: [`legacy_tombstone_error:${safeScopeId}:${tombstone.code}`],
    }
  }

  // 8. Strict restore preflight also blocks on pending operations or isolated keys.
  if (strictEra && !ledger.missing) {
    if (ledger.pendingOps.length > 0) {
      return {
        ok: false,
        code: 'PENDING_OPERATION',
        reason: `Operation ledger has ${ledger.pendingOps.length} unresolved pending operation(s)`,
        blockers: [`pending_operations:${safeScopeId}:${ledger.pendingOps.length}`],
        ledger,
        marker,
      }
    }
    if (ledger.isolatedKeys.size > 0) {
      return {
        ok: false,
        code: 'KEY_ISOLATED',
        reason: `Operation ledger has ${ledger.isolatedKeys.size} isolated key(s)`,
        blockers: [`isolated_keys:${safeScopeId}:${ledger.isolatedKeys.size}`],
        ledger,
        marker,
      }
    }
  }

  return {
    ok: true,
    managed: !ledger.missing,
    missing: ledger.missing,
    degraded: ledger.degraded ?? null,
    ledger,
    marker,
    tombstone,
    identity: {
      project_digest: projectDigest,
      ledger_hash: hash32,
      primary_backend: primaryBackend,
      primary_store_digest: primaryStoreDigest,
      state_dir_digest: stateDirDigest,
      store_group_id: ledger.meta?.store_group_id ?? marker.data?.store_group_id ?? null,
      ledger_id: ledger.meta?.ledger_id ?? marker.data?.ledger_id ?? null,
      store_epoch: ledger.meta?.store_epoch ?? null,
      epoch_number: ledger.meta?.epoch_number ?? 0,
      ledger_seq: Number.isSafeInteger(ledger.meta?.ledger_seq) ? ledger.meta.ledger_seq : 0,
    },
    blockers: [],
  }
}

function collectMarkdownFilesSync(vaultRoot, projectPath, scopeLabel) {
  const folder = resolve(vaultRoot, 'projects', vaultScopeName(projectPath))
  const found = []
  let fInfo
  try { fInfo = lstatSync(folder) }
  catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, files: [] }
    return { ok: false, code: 'VAULT_UNREADABLE', reason: 'Project vault folder cannot be stat-checked' }
  }
  if (fInfo.isSymbolicLink() || !fInfo.isDirectory()) {
    return { ok: false, code: 'SYMLINK_FORBIDDEN', reason: 'Project vault folder is not a valid directory' }
  }
  const walk = dir => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch (error) {
      if (error?.code === 'ENOENT') return { ok: true }
      return { ok: false, code: 'VAULT_UNREADABLE', reason: 'Vault subdirectory unreadable' }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const info = lstatSync(full)
      if (info.isSymbolicLink()) return { ok: false, code: 'SYMLINK_FORBIDDEN', reason: 'Symlink found inside project vault folder' }
      if (info.isDirectory()) {
        const sub = walk(full)
        if (!sub.ok) return sub
      } else if (info.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(folder, full).split(sep).join('/')
        const digestInfo = readRegularFileDigestSync(full)
        if (!digestInfo.ok) return { ok: false, code: 'VAULT_UNREADABLE', reason: `Failed to read vault note (${digestInfo.code})` }
        found.push({
          role: 'markdown_note',
          scope: scopeLabel,
          slot_digest: digestHex(projectPath).slice(0, 16),
          rel_path: rel,
          bytes: digestInfo.bytes,
          sha256: digestInfo.sha256,
        })
      }
    }
    return { ok: true }
  }
  const res = walk(folder)
  if (!res.ok) return res
  return { ok: true, files: found }
}

function computeManifestSelfDigest(payload) {
  const { manifest_digest: _omit, ...rest } = payload
  return digestHex(JSON.stringify(rest))
}

/**
 * Create a verifiable quiesced backup snapshot manifest binding canonical repo, backend,
 * store-group identity, SQLite consistent DB, Markdown notes, ledger, anchor, legacy tombstone
 * and any recoverable trash/history files referenced by the ledger.
 */
export async function createSnapshotManifest({
  canonicalProject,
  primaryBackend,
  databasePath = '',
  vaultPath = '',
  stateDir,
  verifiedWorktrees = [],
  outPath = '',
}) {
  const primaryStorePath = primaryBackend === 'markdown' ? vaultPath : databasePath
  const verified = verifyManagedStateReadOnly({
    canonicalProject,
    primaryBackend,
    primaryStorePath,
    stateDir,
    strictEra: true,
    requireManaged: true,
    requireHealthyStore: true,
  })
  if (!verified.ok) {
    return { ok: false, code: verified.code, reason: verified.reason, blockers: verified.blockers }
  }

  const hash32 = verified.identity.ledger_hash
  const lp = ledgerFilePath(stateDir, canonicalProject)
  const ap = ledgerAnchorPath(stateDir, canonicalProject)

  // Refuse snapshotting while active SQLite rollback/WAL journals exist (not quiesced).
  if (hasActiveSqliteJournal(lp)) {
    return { ok: false, code: 'BACKUP_NOT_QUIESCED', reason: 'Operation ledger has an active SQLite journal; stop writers before snapshotting', blockers: [`ledger_active_journal:${hash32}`] }
  }
  const ledgerHealth = checkSqliteReadOnlyHealth(lp, { integrityCheck: false })
  {
    let ldb = null
    try {
      ldb = new DatabaseSync(lp, { readOnly: true })
      const ic = ldb.prepare('PRAGMA integrity_check(1)').get()
      if (!ic || Object.values(ic)[0] !== 'ok') {
        return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger integrity_check failed', blockers: [`ledger_integrity_failed:${hash32}`] }
      }
    } catch {
      return { ok: false, code: 'LEDGER_CORRUPT', reason: 'Ledger integrity_check failed', blockers: [`ledger_integrity_failed:${hash32}`] }
    } finally {
      try { ldb?.close() } catch { /* ignore */ }
    }
  }
  void ledgerHealth

  const members = []
  const addMember = (role, id, filePath, extra = {}) => {
    const d = readRegularFileDigestSync(filePath)
    if (!d.ok) return { ok: false, role, id, code: d.code }
    members.push({ role, id, bytes: d.bytes, sha256: d.sha256, ...extra })
    return { ok: true }
  }

  // Required coordination state members:
  for (const [role, id, fp] of [
    ['ledger', `ledger/${hash32}.sqlite`, lp],
    ['ledger_anchor', `ledger-anchors/${hash32}.json`, ap],
    ['store_group_marker', `store-group-marker/${primaryBackend}/${hash32}`, verified.marker.path],
  ]) {
    const r = addMember(role, id, fp)
    if (!r.ok) {
      return { ok: false, code: 'BACKUP_INCOMPLETE', reason: `Required snapshot member ${role} is unavailable (${r.code})`, blockers: [`snapshot_member_unavailable:${role}`] }
    }
  }

  // Optional Beta 1 v1 tombstone (required in snapshot if currently present):
  if (verified.tombstone?.exists) {
    const r = addMember('legacy_tombstone', `legacy-worktree/${hash32}.json`, verified.tombstone.path)
    if (!r.ok) {
      return { ok: false, code: 'BACKUP_INCOMPLETE', reason: `Legacy tombstone unreadable (${r.code})`, blockers: ['snapshot_member_unavailable:legacy_tombstone'] }
    }
  }

  // SQLite consistent backup member (required if primaryBackend === 'sqlite', or included if file exists):
  const canonDb = databasePath ? canonicalLocation(databasePath) : ''
  if (canonDb) {
    const dbExists = (() => { try { lstatSync(canonDb); return true } catch { return false } })()
    if (primaryBackend === 'sqlite' || dbExists) {
      if (hasActiveSqliteJournal(canonDb)) {
        return { ok: false, code: 'BACKUP_NOT_QUIESCED', reason: 'SQLite database has an active journal; stop writers before snapshotting', blockers: ['sqlite_active_journal'] }
      }
      const dbHealth = checkSqliteReadOnlyHealth(canonDb, { integrityCheck: true })
      if (!dbHealth.ok) {
        return { ok: false, code: dbHealth.code, reason: dbHealth.reason, blockers: [`sqlite_unhealthy:${dbHealth.code}`] }
      }
      if (dbHealth.exists) {
        const r = addMember('sqlite_db', `sqlite/${basename(canonDb)}`, canonDb)
        if (!r.ok) {
          return { ok: false, code: 'BACKUP_INCOMPLETE', reason: `SQLite database unreadable (${r.code})`, blockers: ['snapshot_member_unavailable:sqlite_db'] }
        }
      }
    }
  }

  // Markdown vault members (canonical project + verified linked worktree legacy folders if vault configured):
  const canonVault = vaultPath ? canonicalLocation(vaultPath) : ''
  if (canonVault) {
    const vaultCheck = checkVaultReadOnlyHealth(canonVault)
    if (primaryBackend === 'markdown' && !vaultCheck.ok) {
      return { ok: false, code: vaultCheck.code, reason: vaultCheck.reason, blockers: [`vault_unhealthy:${vaultCheck.code}`] }
    }
    if (vaultCheck.ok) {
      const scopes = [{ label: 'canonical', path: canonicalProject }, ...verifiedWorktrees.map(wt => ({ label: 'worktree', path: wt }))]
      for (const sc of scopes) {
        const collected = collectMarkdownFilesSync(canonVault, sc.path, sc.label)
        if (!collected.ok) {
          return { ok: false, code: collected.code, reason: collected.reason, blockers: [`vault_scan_failed:${collected.code}`] }
        }
        for (const f of collected.files) {
          members.push({
            role: 'markdown_note',
            id: `vault/${f.scope}/${f.slot_digest}/${f.rel_path}`,
            scope: f.scope,
            slot_digest: f.slot_digest,
            rel_path: f.rel_path,
            bytes: f.bytes,
            sha256: f.sha256,
          })
        }
      }
    }
  }

  // Recoverable trash & history files referenced by ledger operations:
  const slots = listLedgerRecoverableSlotsReadOnly(lp)
  if (!slots.ok) {
    return { ok: false, code: slots.code, reason: slots.reason, blockers: [`ledger_slots_error:${slots.code}`] }
  }
  const seenTrash = new Set()
  for (const item of slots.trashSlots) {
    if (seenTrash.has(item.slot)) continue
    seenTrash.add(item.slot)
    const fp = resolve(stateDir, 'trash', item.slot)
    const d = readRegularFileDigestSync(fp)
    if (d.ok) {
      members.push({ role: 'recoverable_trash', id: `trash/${item.slot}`, slot: item.slot, bytes: d.bytes, sha256: d.sha256 })
    } else if (item.status !== 'COMMITTED') {
      return { ok: false, code: 'BACKUP_INCOMPLETE', reason: 'Referenced recoverable trash file is missing', blockers: [`snapshot_member_missing:recoverable_trash:${item.slot}`] }
    }
  }
  const seenHist = new Set()
  for (const item of slots.historySlots) {
    if (seenHist.has(item.slot)) continue
    seenHist.add(item.slot)
    const fp = resolve(stateDir, 'history', item.slot)
    const d = readRegularFileDigestSync(fp)
    if (d.ok) {
      members.push({ role: 'recoverable_history', id: `history/${item.slot}`, slot: item.slot, bytes: d.bytes, sha256: d.sha256 })
    }
  }

  members.sort((a, b) => a.id.localeCompare(b.id))
  const manifest = {
    schema: SNAPSHOT_SCHEMA_VERSION,
    snapshot_id: `snap_${randomUUID().replace(/-/g, '')}`,
    created_at: new Date().toISOString(),
    project_digest: verified.identity.project_digest,
    ledger_hash: verified.identity.ledger_hash,
    primary_backend: verified.identity.primary_backend,
    primary_store_digest: verified.identity.primary_store_digest,
    state_dir_digest: verified.identity.state_dir_digest,
    store_group_id: verified.identity.store_group_id,
    ledger_id: verified.identity.ledger_id,
    store_epoch: verified.identity.store_epoch,
    epoch_number: verified.identity.epoch_number,
    ledger_seq: verified.identity.ledger_seq,
    member_count: members.length,
    members,
  }
  manifest.manifest_digest = computeManifestSelfDigest(manifest)

  if (outPath) {
    const absOut = resolve(outPath)
    await mkdir(dirname(absOut), { recursive: true, mode: 0o700 })
    const tmp = `${absOut}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, absOut)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
  }
  return { ok: true, manifest }
}

/**
 * Pure read-only verification of a snapshot manifest against live/restored store + stateDir.
 * Verifies manifest integrity, store-group & era binding, AND every required member's SHA-256.
 */
export async function verifySnapshotManifest({
  manifestPath,
  canonicalProject,
  primaryBackend,
  databasePath = '',
  vaultPath = '',
  stateDir,
  verifiedWorktrees = [],
}) {
  let manifest
  try {
    const info = lstatSync(manifestPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      return { ok: false, code: 'BACKUP_INCOMPLETE', reason: 'Snapshot manifest path is not a regular file', blockers: ['snapshot_manifest_invalid'] }
    }
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      code: error?.code === 'ENOENT' ? 'BACKUP_INCOMPLETE' : 'STATE_CORRUPT',
      reason: error?.code === 'ENOENT' ? 'Snapshot manifest file is missing' : 'Snapshot manifest cannot be read or parsed',
      blockers: [error?.code === 'ENOENT' ? 'snapshot_manifest_missing' : 'snapshot_manifest_corrupt'],
    }
  }

  if (
    !manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.schema !== SNAPSHOT_SCHEMA_VERSION
    || typeof manifest.snapshot_id !== 'string'
    || !Array.isArray(manifest.members)
    || typeof manifest.manifest_digest !== 'string'
    || computeManifestSelfDigest(manifest) !== manifest.manifest_digest
  ) {
    return { ok: false, code: 'BACKUP_INCOMPLETE', reason: 'Snapshot manifest integrity digest mismatch or corrupt schema', blockers: ['snapshot_manifest_digest_mismatch'] }
  }

  const primaryStorePath = primaryBackend === 'markdown' ? vaultPath : databasePath
  const live = verifyManagedStateReadOnly({
    canonicalProject,
    primaryBackend,
    primaryStorePath,
    stateDir,
    strictEra: true,
    requireManaged: true,
    requireHealthyStore: true,
  })
  if (!live.ok) {
    return { ok: false, code: live.code, reason: live.reason, blockers: live.blockers }
  }

  // Binding match against snapshot identity & era:
  const id = live.identity
  if (
    manifest.project_digest !== id.project_digest
    || manifest.primary_backend !== id.primary_backend
    || manifest.primary_store_digest !== id.primary_store_digest
    || manifest.state_dir_digest !== id.state_dir_digest
    || manifest.store_group_id !== id.store_group_id
    || manifest.ledger_id !== id.ledger_id
    || manifest.store_epoch !== id.store_epoch
    || manifest.epoch_number !== id.epoch_number
    || manifest.ledger_seq !== id.ledger_seq
  ) {
    return {
      ok: false,
      code: 'STATE_IDENTITY_MISMATCH',
      reason: 'Live store/ledger identity or era does not match snapshot manifest',
      blockers: [`snapshot_identity_mismatch:${manifest.snapshot_id}`],
    }
  }

  const canonDb = databasePath ? canonicalLocation(databasePath) : ''
  const canonVault = vaultPath ? canonicalLocation(vaultPath) : ''
  const worktreeByDigest = new Map(verifiedWorktrees.map(wt => [digestHex(wt).slice(0, 16), wt]))
  const blockers = []

  const resolveMemberPath = member => {
    switch (member.role) {
      case 'ledger': return ledgerFilePath(stateDir, canonicalProject)
      case 'ledger_anchor': return ledgerAnchorPath(stateDir, canonicalProject)
      case 'store_group_marker': return live.marker.path
      case 'legacy_tombstone': return resolve(stateDir, 'legacy-worktree', `${id.ledger_hash}.json`)
      case 'sqlite_db': return canonDb
      case 'recoverable_trash': return member.slot ? resolve(stateDir, 'trash', member.slot) : ''
      case 'recoverable_history': return member.slot ? resolve(stateDir, 'history', member.slot) : ''
      case 'markdown_note': {
        if (!canonVault || !member.rel_path) return ''
        const baseProj = member.scope === 'canonical' ? canonicalProject : worktreeByDigest.get(member.slot_digest)
        if (!baseProj) return ''
        const folder = resolve(canonVault, 'projects', vaultScopeName(baseProj))
        const target = resolve(folder, member.rel_path)
        const rel = relative(folder, target)
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return ''
        return target
      }
      default: return ''
    }
  }

  const requiredRoles = new Set(['ledger', 'ledger_anchor', 'store_group_marker'])
  const seenRoles = new Set()
  for (const member of manifest.members) {
    seenRoles.add(member.role)
    const fp = resolveMemberPath(member)
    if (!fp) {
      blockers.push(`snapshot_member_unresolvable:${member.id}`)
      continue
    }
    const actual = readRegularFileDigestSync(fp)
    if (!actual.ok) {
      blockers.push(`snapshot_member_missing:${member.id}:${actual.code}`)
      continue
    }
    if (actual.bytes !== member.bytes || actual.sha256 !== member.sha256) {
      blockers.push(`snapshot_member_digest_mismatch:${member.id}`)
    }
  }
  for (const req of requiredRoles) {
    if (!seenRoles.has(req)) blockers.push(`snapshot_missing_required_role:${req}`)
  }

  if (blockers.length > 0) {
    return {
      ok: false,
      code: 'BACKUP_INCOMPLETE',
      reason: `Snapshot verification failed (${blockers.length} member mismatch or missing)`,
      blockers,
      snapshot_id: manifest.snapshot_id,
    }
  }
  return {
    ok: true,
    code: 'OK',
    snapshot_id: manifest.snapshot_id,
    verified_members: manifest.members.length,
    identity: id,
    blockers: [],
  }
}

/**
 * Pure read-only verification for explicit first-time upgrade or fresh empty initialization.
 * Ensures known-source 0.6/beta.1 stores or truly empty stores are compatible and have no
 * broken/mismatched 0.7 managed state.
 */
export function verifyUpgradeSourceReadOnly({
  source,
  canonicalProject,
  primaryBackend,
  databasePath = '',
  vaultPath = '',
  stateDir,
}) {
  if (!['empty', '0.6', 'beta.1'].includes(source)) {
    return { ok: false, code: 'INVALID_ARGUMENT', reason: '--upgrade-source must be empty, 0.6 or beta.1', blockers: ['invalid_upgrade_source'] }
  }
  const primaryStorePath = primaryBackend === 'markdown' ? vaultPath : databasePath
  const projectDigest = digestHex(canonicalProject)
  const hash32 = projectDigest.slice(0, 32)
  const safeScopeId = `${primaryBackend}:${hash32.slice(0, 12)}`
  const canonStore = canonicalLocation(primaryStorePath)

  // Check store-group marker & ledger: first-time upgrade/empty MUST NOT overwrite an existing managed store or missing-state managed store.
  const marker = readStoreGroupMarkerReadOnly({ backend: primaryBackend, storePath: canonStore, canonicalProject })
  if (!marker.ok) {
    return { ok: false, code: marker.code, reason: marker.reason, blockers: [`store_group_marker_error:${safeScopeId}:${marker.code}`] }
  }
  if (marker.exists) {
    return { ok: false, code: 'ALREADY_MANAGED', reason: 'Store already carries a 0.7 store-group marker; use --verify-restore instead of first-time upgrade', blockers: [`already_managed:${safeScopeId}`] }
  }
  const lp = stateDir ? ledgerFilePath(stateDir, canonicalProject) : ''
  const ledger = inspectLedgerReadOnly({
    ledgerPath: lp,
    projectDigest,
    primaryBackend,
    primaryStoreDigest: digestHex(canonStore),
  })
  if (!ledger.ok) {
    return { ok: false, code: ledger.code, reason: ledger.reason, blockers: [`ledger_error:${safeScopeId}:${ledger.code}`] }
  }
  if (!ledger.missing) {
    return { ok: false, code: 'ALREADY_MANAGED', reason: 'Operation ledger already exists for this repository; use --verify-restore', blockers: [`ledger_already_exists:${safeScopeId}`] }
  }

  // Validate v1 tombstone if present (corrupt tombstone always blocks; disallowed on 'empty').
  const tomb = readTombstoneReadOnlySync(stateDir, canonicalProject)
  if (!tomb.ok) {
    return { ok: false, code: tomb.code, reason: tomb.reason, blockers: [`legacy_tombstone_error:${safeScopeId}:${tomb.code}`] }
  }
  if (source === 'empty' && tomb.exists) {
    return { ok: false, code: 'NOT_EMPTY_STORE', reason: 'Legacy worktree tombstone exists; store is not empty', blockers: [`non_empty_tombstone:${safeScopeId}`] }
  }

  if (primaryBackend === 'sqlite') {
    const health = checkSqliteReadOnlyHealth(canonStore, { integrityCheck: true })
    if (!health.ok) {
      return { ok: false, code: health.code, reason: health.reason, blockers: [`sqlite_unhealthy:${health.code}`] }
    }
    if (source === 'empty' && health.exists && health.records > 0) {
      // Check specifically whether THIS canonical project has records.
      let count = 0
      let db = null
      try {
        db = new DatabaseSync(canonStore, { readOnly: true })
        count = db.prepare('SELECT count(*) AS n FROM memories WHERE project = ?').get(canonicalProject).n
      } finally {
        try { db?.close() } catch { /* ignore */ }
      }
      if (count > 0) {
        return { ok: false, code: 'NOT_EMPTY_STORE', reason: 'SQLite database already contains records for this repository; specify --upgrade-source 0.6 or beta.1', blockers: [`non_empty_sqlite:${safeScopeId}`] }
      }
    }
    return { ok: true, code: 'OK', source, backend: primaryBackend, existing_records: health.exists ? health.records : 0, blockers: [] }
  }

  // Markdown backend:
  const vHealth = checkVaultReadOnlyHealth(canonStore)
  if (!vHealth.ok) {
    return { ok: false, code: vHealth.code, reason: vHealth.reason, blockers: [`vault_unhealthy:${vHealth.code}`] }
  }
  const collected = collectMarkdownFilesSync(canonStore, canonicalProject, 'canonical')
  if (!collected.ok) {
    return { ok: false, code: collected.code, reason: collected.reason, blockers: [`vault_scan_failed:${collected.code}`] }
  }
  if (source === 'empty' && collected.files.length > 0) {
    return { ok: false, code: 'NOT_EMPTY_STORE', reason: 'Vault project folder already contains Markdown notes; specify --upgrade-source 0.6 or beta.1', blockers: [`non_empty_vault:${safeScopeId}`] }
  }
  return { ok: true, code: 'OK', source, backend: primaryBackend, existing_notes: collected.files.length, blockers: [] }
}
