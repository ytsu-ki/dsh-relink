// Inspect memory data before an upgrade or rollback, and optionally remove derived index files.
// Canonical data (SQLite records, Markdown notes, history, trash) and coordination state
// (operation ledgers in stateDir/ledger, ledger anchors in stateDir/ledger-anchors and
// Beta 1 v1 tombstones in stateDir/legacy-worktree) are NEVER deleted by cleanup flags.
//
//   node scripts/migrate.mjs [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --remove-legacy-snapshots   # delete 0.5.x Orama JSON snapshots
//   node scripts/migrate.mjs --remove-catalogs           # delete derived SQLite catalogs (rebuilt on next use)
//   node scripts/migrate.mjs --refresh-epoch --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
import { parseArgs } from 'node:util'
import { readFile, readdir, stat, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { localSettingsPath, dataRoot } from '../lib/dsh/config.js'
import { projectScope } from '../lib/core/scope.js'
import { digestHex } from '../lib/core/tokens.js'
import { canonicalLocation, inspectLedgerFileSummary, ledgerFilePath, withLedgerWriteTransaction } from '../lib/core/ledger.js'

const { values } = parseArgs({ options: {
  'state-dir': { type: 'string' },
  database: { type: 'string' },
  vault: { type: 'string' },
  project: { type: 'string' },
  backend: { type: 'string' },
  'remove-legacy-snapshots': { type: 'boolean', default: false },
  'remove-catalogs': { type: 'boolean', default: false },
  'refresh-epoch': { type: 'boolean', default: false },
} })
for (const key of ['state-dir', 'database', 'vault', 'project']) {
  if (values[key] && !isAbsolute(values[key])) throw new Error(`--${key} must be absolute`)
}
if (values.backend && values.backend !== 'sqlite' && values.backend !== 'markdown') {
  throw new Error('--backend must be sqlite or markdown')
}

let local = {}
try { local = JSON.parse(await readFile(localSettingsPath(), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') local = { error: 'local settings file is not valid JSON' } }
const root = dataRoot(process.env, homedir())
const stateDir = values['state-dir'] ?? local.basicMemoryConfig ?? join(root, 'data', 'basic-memory')
const database = values.database ?? join(root, 'data', 'dsh-memory-team.sqlite')
const vault = values.vault ?? local.knowledgeRoot ?? ''

if (values['refresh-epoch']) {
  if (!values.project) throw new Error('--refresh-epoch requires --project <absolute-path>')
  const scope = await projectScope(values.project)
  if (scope.remote || !scope.project) throw new Error('Unable to resolve local canonical project scope')
  const backend = values.backend || (vault ? 'markdown' : 'sqlite')
  const storeLoc = backend === 'markdown' ? canonicalLocation(vault) : canonicalLocation(database)
  if (!storeLoc) throw new Error(`Missing store path for backend ${backend}`)
  const lp = ledgerFilePath(stateDir, scope.project)
  const result = await withLedgerWriteTransaction({
    ledgerPath: lp,
    projectDigest: digestHex(scope.project),
    primaryBackend: backend,
    primaryStoreDigest: digestHex(storeLoc),
    initialEpochNumber: 2,
  }, async tx => {
    const pending = tx.getPendingOps()
    if (pending.length > 0) {
      throw Object.assign(new Error('Cannot refresh store epoch while pending operations exist; reconcile them first'), { code: 'OPERATION_PENDING' })
    }
    const meta = tx.getMeta()
    const next = meta.epoch_number === 2 && meta.created_at === meta.updated_at && meta.next_gen_seq === 1
      ? meta
      : tx.bumpEpoch()
    return {
      refreshed: true,
      project: scope.project,
      primary_backend: next.primary_backend,
      store_epoch: next.store_epoch,
      epoch_number: next.epoch_number,
    }
  })
  console.log(JSON.stringify(result, null, 2))
  process.exit(0)
}

const report = {
  settings: { file: localSettingsPath(), ...local },
  state_dir: stateDir,
  state_dir_exists: false,
  database: null,
  vault: null,
  ledgers: { protected_from_cleanup: true, total: 0, healthy: 0, corrupt: 0, missing_for_anchors: 0, pending_operations: 0, isolated_keys: 0, entries: [] },
  legacy_tombstones: { protected_from_cleanup: true, total: 0, healthy: 0, corrupt: 0, files: [] },
  consistency: { ready: true, blockers: [] },
  derived: { legacy_snapshots: [], catalogs: [] },
  removed: [],
}

try {
  const s = await stat(stateDir)
  report.state_dir_exists = s.isDirectory()
  if (!s.isDirectory()) {
    report.consistency.ready = false
    report.consistency.blockers.push('state_dir_not_directory')
  }
} catch (error) {
  if (error?.code !== 'ENOENT') {
    report.consistency.ready = false
    report.consistency.blockers.push(`state_dir_unreadable:${error?.code || 'unknown'}`)
  }
}

try {
  await stat(database)
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    report.database = {
      path: database,
      user_version: db.prepare('PRAGMA user_version').get().user_version,
      records: db.prepare('SELECT count(*) AS n FROM memories').get().n,
      projects: db.prepare('SELECT count(DISTINCT project) AS n FROM memories').get().n,
      compatible_with: '0.5.x, 0.6.x and 0.7.x (schema version 1)',
    }
  } finally { db.close() }
} catch (error) { report.database = error.code === 'ENOENT' ? { path: database, exists: false } : { path: database, error: error.message } }

if (vault) {
  try {
    const projects = await readdir(join(vault, 'projects')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const counts = {}
    for (const project of projects) for (const folder of ['facts', 'journal']) {
      counts[folder] = (counts[folder] ?? 0) + (await readdir(join(vault, 'projects', project, folder)).catch(() => [])).filter(name => name.endsWith('.md')).length
    }
    report.vault = { path: vault, project_folders: projects.length, notes: counts }
  } catch (error) { report.vault = { path: vault, error: error.code ?? error.message } }
}

// Read-only inspection of per-repo operation ledgers (never deleted by cleanup flags).
const ledgerDir = join(stateDir, 'ledger')
const seenLedgerHashes = new Set()
for (const name of (await readdir(ledgerDir).catch(() => [])).sort()) {
  if (!/^[0-9a-f]{32}\.sqlite$/.test(name)) continue
  seenLedgerHashes.add(name.slice(0, 32))
  const full = join(ledgerDir, name)
  const summary = inspectLedgerFileSummary(full)
  report.ledgers.total++
  if (!summary.ok) {
    report.ledgers.corrupt++
    report.ledgers.entries.push({ file: name, ok: false, code: summary.code })
    report.consistency.ready = false
    report.consistency.blockers.push(`ledger_error:${name}:${summary.code}`)
  } else if (!summary.missing) {
    report.ledgers.healthy++
    report.ledgers.pending_operations += summary.pending_operations.length
    report.ledgers.isolated_keys += summary.isolated_keys.length
    report.ledgers.entries.push({ file: name, ...summary })
    if (summary.pending_operations.length > 0) {
      report.consistency.ready = false
      report.consistency.blockers.push(`pending_operations:${name}:${summary.pending_operations.length}`)
    }
    if (summary.isolated_keys.length > 0) {
      report.consistency.ready = false
      report.consistency.blockers.push(`isolated_keys:${name}:${summary.isolated_keys.length}`)
    }
  }
}

// Read-only inspection of ledger anchors (detect missing ledger files when stateDir was partially wiped).
const anchorDir = join(stateDir, 'ledger-anchors')
for (const name of (await readdir(anchorDir).catch(() => [])).sort()) {
  if (!/^[0-9a-f]{32}\.json$/.test(name)) continue
  const hash = name.slice(0, 32)
  if (!seenLedgerHashes.has(hash)) {
    report.ledgers.missing_for_anchors++
    report.ledgers.entries.push({ file: `${hash}.sqlite`, ok: false, code: 'LEDGER_MISSING' })
    report.consistency.ready = false
    report.consistency.blockers.push(`ledger_missing:${hash}.sqlite`)
  }
}

// Read-only inspection of Beta 1 v1 tombstone files (never deleted or guessed automatically).
const tombstoneDir = join(stateDir, 'legacy-worktree')
for (const name of (await readdir(tombstoneDir).catch(() => [])).sort()) {
  if (!/^[0-9a-f]{32}\.json$/.test(name)) continue
  const full = join(tombstoneDir, name)
  report.legacy_tombstones.total++
  try {
    const parsed = JSON.parse(await readFile(full, 'utf8'))
    const valid = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.superseded && typeof parsed.superseded === 'object' && !Array.isArray(parsed.superseded)
      && Object.values(parsed.superseded).every(v => Array.isArray(v) && v.every(item => typeof item === 'string'))
    if (!valid) {
      report.legacy_tombstones.corrupt++
      report.legacy_tombstones.files.push({ file: name, ok: false, code: 'LEGACY_STATE_CORRUPT' })
      report.consistency.ready = false
      report.consistency.blockers.push(`tombstone_corrupt:${name}`)
    } else {
      report.legacy_tombstones.healthy++
      const bucketCount = Object.keys(parsed.superseded).length
      const keyCount = Object.values(parsed.superseded).reduce((sum, list) => sum + list.length, 0)
      report.legacy_tombstones.files.push({ file: name, ok: true, version: parsed.version ?? 1, buckets: bucketCount, keys: keyCount })
    }
  } catch {
    report.legacy_tombstones.corrupt++
    report.legacy_tombstones.files.push({ file: name, ok: false, code: 'LEGACY_STATE_UNREADABLE' })
    report.consistency.ready = false
    report.consistency.blockers.push(`tombstone_unreadable:${name}`)
  }
}

// Derived caches ONLY (recall-index); never includes ledger/, legacy-worktree/, history/ or trash/.
const indexDir = join(stateDir, 'recall-index')
for (const name of (await readdir(indexDir).catch(() => [])).sort()) {
  if (/^[0-9a-f]{32}\.json$/.test(name)) report.derived.legacy_snapshots.push(join(indexDir, name))
  else if (/^[0-9a-f]{32}\.sqlite(-journal)?$/.test(name)) report.derived.catalogs.push(join(indexDir, name))
}
const remove = async paths => { for (const path of paths) { await rm(path, { force: true }); report.removed.push(path) } }
if (values['remove-legacy-snapshots']) await remove(report.derived.legacy_snapshots)
if (values['remove-catalogs']) await remove(report.derived.catalogs)
console.log(JSON.stringify(report, null, 2))
