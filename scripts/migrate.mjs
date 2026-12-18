// Preflight, inventory, verifiable backup snapshot, upgrade-source check, and derived cache cleanup.
// Canonical data (SQLite records, Markdown notes, history, trash) and coordination state
// (operation ledgers in stateDir/ledger, ledger anchors in stateDir/ledger-anchors,
// external store-group markers and Beta 1 v1 tombstones in stateDir/legacy-worktree)
// are NEVER deleted by cleanup flags.
//
//   node scripts/migrate.mjs [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --verify-restore --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --create-snapshot FILE --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --verify-snapshot FILE --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --upgrade-source empty|0.6|beta.1 --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --remove-legacy-snapshots   # delete 0.5.x Orama JSON snapshots
//   node scripts/migrate.mjs --remove-catalogs           # delete derived SQLite catalogs (rebuilt on next use)
//   node scripts/migrate.mjs --operation-status OP_ID --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
//   node scripts/migrate.mjs --refresh-epoch [--operation-id OP_ID] --project DIR [--backend sqlite|markdown] [--state-dir DIR] [--database FILE] [--vault DIR]
import { parseArgs } from 'node:util'
import { readFile, readdir, lstat, stat, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { basename, dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { localSettingsPath, resolveMemorySettings } from '../lib/dsh/config.js'
import { projectScope } from '../lib/core/scope.js'
import { discoverGitWorktrees } from '../lib/core/git-layout.js'
import { digestHex } from '../lib/core/tokens.js'
import {
  canonicalLocation,
  inspectLedgerFileSummary,
  ledgerFilePath,
  readAnchorReadOnly,
  readOperationReadOnly,
  readStoreGroupMarkerFileReadOnly,
  refreshEpochTransaction,
} from '../lib/core/ledger.js'
import {
  createSnapshotManifest,
  verifyManagedStateReadOnly,
  verifySnapshotManifest,
  verifyUpgradeSourceReadOnly,
} from '../lib/core/state-verify.js'

const { values } = parseArgs({ options: {
  'state-dir': { type: 'string' },
  database: { type: 'string' },
  vault: { type: 'string' },
  project: { type: 'string' },
  'knowledge-project': { type: 'string' },
  backend: { type: 'string' },
  'verify-restore': { type: 'boolean', default: false },
  'create-snapshot': { type: 'string' },
  'verify-snapshot': { type: 'string' },
  'upgrade-source': { type: 'string' },
  'remove-legacy-snapshots': { type: 'boolean', default: false },
  'remove-catalogs': { type: 'boolean', default: false },
  'operation-status': { type: 'string' },
  'operation-id': { type: 'string' },
  'refresh-epoch': { type: 'boolean', default: false },
} })

for (const key of ['state-dir', 'database', 'vault', 'project', 'knowledge-project', 'create-snapshot', 'verify-snapshot']) {
  if (values[key] && !isAbsolute(values[key])) throw new Error(`--${key} must be absolute`)
}
if (values.backend && values.backend !== 'sqlite' && values.backend !== 'markdown') {
  throw new Error('--backend must be sqlite or markdown')
}

const overrides = {}
if (values['state-dir'] !== undefined) overrides.basicMemoryConfig = values['state-dir']
if (values.database !== undefined) overrides.database = values.database
if (values.vault !== undefined) overrides.knowledgeRoot = values.vault
if (values['knowledge-project'] !== undefined) overrides.knowledgeProject = values['knowledge-project']

const { settings, problems } = await resolveMemorySettings(overrides, { home: homedir(), env: process.env })
const stateDir = values['state-dir'] ?? settings.basicMemoryConfig
const database = values.database ?? settings.database
const vault = values.vault ?? settings.knowledgeRoot ?? ''

function resolveEffectiveBackend(scope) {
  if (values.backend) return values.backend
  if (!vault) return 'sqlite'
  if (!settings.knowledgeProject) return 'markdown'
  if (settings.knowledgeProjectCanonical && scope?.project === settings.knowledgeProjectCanonical) return 'markdown'
  return 'sqlite'
}

if (values['operation-status'] !== undefined) {
  const opId = values['operation-status'].trim()
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(opId)) {
    console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', error: 'operation-status requires a valid 8-128 char ASCII operation_id' }, null, 2))
    process.exit(1)
  }
  if (!values.project) {
    console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', error: '--operation-status requires --project <absolute-path>' }, null, 2))
    process.exit(1)
  }
  const scope = await projectScope(values.project, { projectRoot: settings.projectRoot || '' })
  if (scope.remote || !scope.project) {
    console.log(JSON.stringify({ ok: false, code: 'PROJECT_SCOPE_UNAVAILABLE' }, null, 2))
    process.exit(1)
  }
  const backend = resolveEffectiveBackend(scope)
  const primaryStorePath = backend === 'markdown' ? vault : database
  const verified = verifyManagedStateReadOnly({
    canonicalProject: scope.project,
    primaryBackend: backend,
    primaryStorePath,
    stateDir,
    strictEra: false,
    requireManaged: false,
  })
  if (!verified.ok) {
    console.log(JSON.stringify({
      ok: false,
      found: false,
      operation_id: opId,
      code: verified.code,
      blockers: verified.blockers,
    }, null, 2))
    process.exit(1)
  }
  const res = readOperationReadOnly({
    ledgerPath: ledgerFilePath(stateDir, scope.project),
    opId,
    projectDigest: digestHex(scope.project),
    primaryBackend: backend,
    primaryStoreDigest: digestHex(canonicalLocation(primaryStorePath)),
  })
  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, found: false, operation_id: opId, code: res.code }, null, 2))
    process.exit(1)
  }
  if (!res.operation) {
    console.log(JSON.stringify({
      ok: true,
      found: false,
      operation_id: opId,
      project_digest: digestHex(scope.project).slice(0, 16),
      primary_backend: backend,
    }, null, 2))
    process.exit(0)
  }
  let parsedResult = null
  try { parsedResult = res.operation.result_json ? JSON.parse(res.operation.result_json) : null } catch { parsedResult = null }
  console.log(JSON.stringify({
    ok: true,
    found: true,
    operation_id: res.operation.op_id,
    key: res.operation.key,
    op_type: res.operation.op_type,
    status: res.operation.status,
    outcome: res.operation.result_code ?? res.operation.status,
    error_code: res.operation.error_code ?? null,
    result: parsedResult,
    project_digest: digestHex(scope.project).slice(0, 16),
    primary_backend: backend,
  }, null, 2))
  process.exit(0)
}

if (values['refresh-epoch']) {
  if (!values.project) {
    console.log(JSON.stringify({ ok: false, refreshed: false, code: 'INVALID_ARGUMENT', error: '--refresh-epoch requires --project <absolute-path>' }, null, 2))
    process.exit(1)
  }
  try {
    const scope = await projectScope(values.project, { projectRoot: settings.projectRoot || '' })
    if (scope.remote || !scope.project) {
      console.log(JSON.stringify({ ok: false, refreshed: false, code: 'PROJECT_SCOPE_UNAVAILABLE' }, null, 2))
      process.exit(1)
    }
    const backend = resolveEffectiveBackend(scope)
    const storeLoc = backend === 'markdown' ? canonicalLocation(vault) : canonicalLocation(database)
    if (!storeLoc) {
      console.log(JSON.stringify({ ok: false, refreshed: false, code: 'INVALID_ARGUMENT', error: `Missing store path for backend ${backend}` }, null, 2))
      process.exit(1)
    }
    const lp = ledgerFilePath(stateDir, scope.project)
    const result = await refreshEpochTransaction({
      ledgerPath: lp,
      projectDigest: digestHex(scope.project),
      primaryBackend: backend,
      primaryStoreDigest: digestHex(storeLoc),
      storePath: storeLoc,
      canonicalProject: scope.project,
      stateDir,
      operationId: values['operation-id'] ?? null,
    })
    console.log(JSON.stringify(result, null, 2))
    process.exit(0)
  } catch (error) {
    console.log(JSON.stringify({
      ok: false,
      refreshed: false,
      code: error?.code || 'REFRESH_FAILED',
      outcome: error?.outcome || 'NOT_APPLIED',
      error: error?.message || 'Epoch refresh rejected',
    }, null, 2))
    process.exit(1)
  }
}

const targetedMode = Boolean(
  values['verify-restore']
  || values['create-snapshot']
  || values['verify-snapshot']
  || values['upgrade-source']
  || values.project,
)

if (targetedMode) {
  if (!values.project) {
    console.log(JSON.stringify({
      mode: values['verify-snapshot'] ? 'verify-snapshot' : values['create-snapshot'] ? 'create-snapshot' : values['upgrade-source'] ? 'verify-upgrade' : 'verify-restore',
      restore_verified: false,
      consistency: { ready: false, restore_verified: false, code: 'INVALID_ARGUMENT', blockers: ['missing_project_argument'] },
    }, null, 2))
    process.exit(1)
  }

  let scope
  try {
    scope = await projectScope(values.project, { projectRoot: settings.projectRoot || '' })
  } catch (error) {
    console.log(JSON.stringify({
      mode: 'verify-restore',
      restore_verified: false,
      consistency: { ready: false, restore_verified: false, code: error?.code || 'PROJECT_SCOPE_UNAVAILABLE', blockers: ['project_scope_unavailable'] },
    }, null, 2))
    process.exit(1)
  }
  if (scope.remote || !scope.project) {
    console.log(JSON.stringify({
      mode: 'verify-restore',
      restore_verified: false,
      consistency: { ready: false, restore_verified: false, code: 'REMOTE_HOST_UNSUPPORTED', blockers: ['remote_host_unsupported'] },
    }, null, 2))
    process.exit(1)
  }
  if (problems.length && !values.backend && settings.knowledgeProject && !settings.knowledgeProjectCanonical) {
    console.log(JSON.stringify({
      mode: 'verify-restore',
      restore_verified: false,
      consistency: { ready: false, restore_verified: false, code: 'ROUTING_UNRESOLVED', blockers: ['routing_unresolved'] },
    }, null, 2))
    process.exit(1)
  }

  const backend = resolveEffectiveBackend(scope)
  const primaryStorePath = backend === 'markdown' ? vault : database
  const wtInfo = await discoverGitWorktrees(scope.project, scope)
  if (wtInfo.status === 'failed') {
    console.log(JSON.stringify({
      mode: 'verify-restore',
      restore_verified: false,
      consistency: { ready: false, restore_verified: false, code: 'PROJECT_SCOPE_UNAVAILABLE', blockers: [`worktree_probe_failed:${wtInfo.reason}`] },
    }, null, 2))
    process.exit(1)
  }
  const verifiedWorktrees = [...new Set([
    ...wtInfo.worktrees,
    ...(settings.knowledgeProjectLegacyCheckout && settings.knowledgeProjectCanonical === scope.project ? [settings.knowledgeProjectLegacyCheckout] : []),
  ])].sort()

  if (values['create-snapshot']) {
    const snap = await createSnapshotManifest({
      canonicalProject: scope.project,
      primaryBackend: backend,
      databasePath: database,
      vaultPath: vault,
      stateDir,
      verifiedWorktrees,
      outPath: values['create-snapshot'],
    })
    const out = {
      mode: 'create-snapshot',
      project_digest: digestHex(scope.project).slice(0, 16),
      backend,
      consistency: {
        ready: snap.ok,
        restore_verified: snap.ok,
        code: snap.ok ? 'OK' : snap.code,
        blockers: snap.ok ? [] : snap.blockers,
      },
      ...(snap.ok ? { snapshot_id: snap.manifest.snapshot_id, member_count: snap.manifest.member_count, manifest_digest: snap.manifest.manifest_digest } : {}),
    }
    console.log(JSON.stringify(out, null, 2))
    process.exit(snap.ok ? 0 : 1)
  }

  if (values['verify-snapshot']) {
    const verified = await verifySnapshotManifest({
      manifestPath: values['verify-snapshot'],
      canonicalProject: scope.project,
      primaryBackend: backend,
      databasePath: database,
      vaultPath: vault,
      stateDir,
      verifiedWorktrees,
    })
    const out = {
      mode: 'verify-snapshot',
      project_digest: digestHex(scope.project).slice(0, 16),
      backend,
      restore_verified: verified.ok,
      consistency: {
        ready: verified.ok,
        restore_verified: verified.ok,
        code: verified.ok ? 'OK' : verified.code,
        blockers: verified.ok ? [] : verified.blockers,
      },
      ...(verified.snapshot_id ? { snapshot_id: verified.snapshot_id } : {}),
      ...(verified.ok ? { verified_members: verified.verified_members, identity: verified.identity } : {}),
    }
    console.log(JSON.stringify(out, null, 2))
    process.exit(verified.ok ? 0 : 1)
  }

  if (values['upgrade-source']) {
    const check = verifyUpgradeSourceReadOnly({
      source: values['upgrade-source'],
      canonicalProject: scope.project,
      primaryBackend: backend,
      databasePath: database,
      vaultPath: vault,
      stateDir,
    })
    const out = {
      mode: 'verify-upgrade',
      upgrade_source: values['upgrade-source'],
      project_digest: digestHex(scope.project).slice(0, 16),
      backend,
      restore_verified: false,
      consistency: {
        ready: check.ok,
        restore_verified: false,
        code: check.ok ? 'OK' : check.code,
        blockers: check.ok ? [] : check.blockers,
      },
    }
    console.log(JSON.stringify(out, null, 2))
    process.exit(check.ok ? 0 : 1)
  }

  // Restore preflight mode (--verify-restore or targeted --project):
  const verified = verifyManagedStateReadOnly({
    canonicalProject: scope.project,
    primaryBackend: backend,
    primaryStorePath,
    stateDir,
    strictEra: true,
    requireManaged: true,
    requireHealthyStore: true,
  })
  const out = {
    mode: 'verify-restore',
    project_digest: digestHex(scope.project).slice(0, 16),
    backend,
    restore_verified: verified.ok,
    consistency: {
      ready: verified.ok,
      restore_verified: verified.ok,
      code: verified.ok ? 'OK' : verified.code,
      blockers: verified.ok ? [] : verified.blockers,
    },
    ...(verified.ok ? { identity: verified.identity } : {}),
  }
  console.log(JSON.stringify(out, null, 2))
  process.exit(verified.ok ? 0 : 1)
}

// =========================================================================
// Inventory Mode (read-only listing of data/config + cross-check of markers,
// anchors and ledgers; NEVER starts from default ready:true).
// =========================================================================
let local = {}
try { local = JSON.parse(await readFile(localSettingsPath(), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') local = { error: 'local settings file is not valid JSON' } }

const canonDb = database ? canonicalLocation(database) : ''
const canonVault = vault ? canonicalLocation(vault) : ''
const canonStateDir = stateDir ? canonicalLocation(stateDir) : ''
const dbDigest = canonDb ? digestHex(canonDb) : ''
const vaultDigest = canonVault ? digestHex(canonVault) : ''
const stateDirDigest = canonStateDir ? digestHex(canonStateDir) : ''

const report = {
  mode: 'inventory',
  restore_verified: false,
  settings: { file: localSettingsPath(), ...local },
  state_dir: stateDir,
  state_dir_exists: false,
  database: null,
  vault: null,
  store_group_markers: { total: 0, healthy: 0, corrupt: 0, entries: [] },
  ledgers: { protected_from_cleanup: true, total: 0, healthy: 0, corrupt: 0, mismatched: 0, missing_for_anchors: 0, missing_for_markers: 0, pending_operations: 0, isolated_keys: 0, entries: [] },
  legacy_tombstones: { protected_from_cleanup: true, total: 0, healthy: 0, corrupt: 0, files: [] },
  consistency: { ready: false, restore_verified: false, status: 'unverified_restore', code: 'RESTORE_UNVERIFIED', blockers: [] },
  derived: { legacy_snapshots: [], catalogs: [] },
  removed: [],
}

let firstBlockerCode = null
const addBlocker = (code, label) => {
  if (!firstBlockerCode) firstBlockerCode = code
  report.consistency.blockers.push(label)
}

try {
  const s = await stat(stateDir)
  report.state_dir_exists = s.isDirectory()
  if (!s.isDirectory()) {
    addBlocker('STATE_REQUIRED', 'state_dir_not_directory')
  }
} catch (error) {
  if (error?.code !== 'ENOENT') {
    addBlocker('LEDGER_UNREADABLE', `state_dir_unreadable:${error?.code || 'unknown'}`)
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
} catch (error) { report.database = error.code === 'ENOENT' ? { path: database, exists: false } : { path: database, error: error.code ?? 'DATABASE_UNAVAILABLE' } }

if (vault) {
  try {
    const projects = await readdir(join(vault, 'projects')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const counts = {}
    for (const project of projects) for (const folder of ['facts', 'journal']) {
      counts[folder] = (counts[folder] ?? 0) + (await readdir(join(vault, 'projects', project, folder)).catch(() => [])).filter(name => name.endsWith('.md')).length
    }
    report.vault = { path: vault, project_folders: projects.length, notes: counts }
  } catch (error) { report.vault = { path: vault, error: error.code ?? 'VAULT_UNREADABLE' } }
}

// Discover external store-group markers outside stateDir (SQLite sidecars + Vault project dotfiles).
const markersByHash = new Map()
const inspectMarkerFile = (filePath, expectedBackend, expectedStoreDigest, safeId) => {
  report.store_group_markers.total++
  const res = readStoreGroupMarkerFileReadOnly(filePath)
  if (!res.ok) {
    report.store_group_markers.corrupt++
    report.store_group_markers.entries.push({ id: safeId, ok: false, code: res.code })
    addBlocker(res.code, `store_group_marker_error:${safeId}:${res.code}`)
    return
  }
  if (!res.exists) return
  const m = res.data
  const storeMatches = m.backend === expectedBackend && m.store_digest === expectedStoreDigest
  const stateMatches = !stateDirDigest || m.state_dir_digest === stateDirDigest
  report.store_group_markers.healthy++
  report.store_group_markers.entries.push({
    id: safeId,
    ok: storeMatches && stateMatches,
    backend: m.backend,
    ledger_hash: m.ledger_hash,
    store_group_id: m.store_group_id,
    ledger_id: m.ledger_id,
    epoch_number: m.epoch_number,
    ledger_seq: m.ledger_seq,
  })
  markersByHash.set(`${m.backend}:${m.ledger_hash}`, m)
  if (!storeMatches) {
    addBlocker('STATE_IDENTITY_MISMATCH', `store_group_store_mismatch:${m.backend}:${m.ledger_hash}`)
  } else if (!stateMatches) {
    addBlocker('STATE_IDENTITY_MISMATCH', `store_group_state_dir_mismatch:${m.backend}:${m.ledger_hash}`)
  }
}

if (canonDb) {
  const dbDir = dirname(canonDb)
  const dbPrefix = `${basename(canonDb)}.dsh-sg.`
  for (const name of (await readdir(dbDir).catch(() => [])).sort()) {
    if (!name.startsWith(dbPrefix) || !name.endsWith('.json')) continue
    const hashPart = name.slice(dbPrefix.length, -'.json'.length)
    if (!/^[0-9a-f]{32}$/.test(hashPart)) continue
    inspectMarkerFile(join(dbDir, name), 'sqlite', dbDigest, `sqlite:${hashPart}`)
  }
}
if (canonVault) {
  const projectsDir = join(canonVault, 'projects')
  for (const dirName of (await readdir(projectsDir).catch(() => [])).sort()) {
    const markerPath = join(projectsDir, dirName, '.dsh-store-group.json')
    const exists = await lstat(markerPath).then(() => true, () => false)
    if (!exists) continue
    inspectMarkerFile(markerPath, 'markdown', vaultDigest, `markdown:${dirName.slice(-12)}`)
  }
}

// Read-only inspection of per-repo operation ledgers (never deleted by cleanup flags).
const ledgerDir = join(stateDir, 'ledger')
const seenLedgerHashes = new Set()
const ledgersByBackendHash = new Map()
for (const name of (await readdir(ledgerDir).catch(() => [])).sort()) {
  if (!/^[0-9a-f]{32}\.sqlite$/.test(name)) continue
  const hash32 = name.slice(0, 32)
  seenLedgerHashes.add(hash32)
  const full = join(ledgerDir, name)
  const summary = inspectLedgerFileSummary(full)
  report.ledgers.total++
  if (!summary.ok) {
    report.ledgers.corrupt++
    report.ledgers.entries.push({ file: name, ok: false, code: summary.code })
    addBlocker(summary.code, `ledger_error:${name}:${summary.code}`)
  } else if (!summary.missing) {
    const expectedStoreDigest = summary.primary_backend === 'markdown' ? vaultDigest : dbDigest
    let mismatched = false
    if (expectedStoreDigest && summary.primary_store_digest !== expectedStoreDigest) {
      mismatched = true
      report.ledgers.mismatched++
      addBlocker('STATE_IDENTITY_MISMATCH', `ledger_store_mismatch:${name}`)
    }
    if (summary.state_dir_digest && stateDirDigest && summary.state_dir_digest !== stateDirDigest) {
      mismatched = true
      report.ledgers.mismatched++
      addBlocker('STATE_IDENTITY_MISMATCH', `ledger_state_dir_mismatch:${name}`)
    }
    const marker = markersByHash.get(`${summary.primary_backend}:${hash32}`)
    if (marker) {
      if (
        (summary.store_group_id && marker.store_group_id !== summary.store_group_id)
        || (summary.ledger_id && marker.ledger_id !== summary.ledger_id)
        || summary.epoch_number !== marker.epoch_number
        || summary.ledger_seq !== marker.ledger_seq
        || summary.store_epoch !== marker.store_epoch
      ) {
        mismatched = true
        report.ledgers.mismatched++
        addBlocker('STATE_IDENTITY_MISMATCH', `ledger_era_mismatch:${name}`)
      }
    } else if (summary.store_group_id) {
      mismatched = true
      report.ledgers.mismatched++
      addBlocker('STATE_IDENTITY_MISMATCH', `store_group_marker_missing:${name}`)
    }

    if (!mismatched) report.ledgers.healthy++
    report.ledgers.pending_operations += summary.pending_operations.length
    report.ledgers.isolated_keys += summary.isolated_keys.length
    report.ledgers.entries.push({ file: name, ...summary, identity_matched: !mismatched })
    ledgersByBackendHash.set(`${summary.primary_backend}:${hash32}`, summary)
    if (summary.pending_operations.length > 0) {
      addBlocker('PENDING_OPERATION', `pending_operations:${name}:${summary.pending_operations.length}`)
    }
    if (summary.isolated_keys.length > 0) {
      addBlocker('KEY_ISOLATED', `isolated_keys:${name}:${summary.isolated_keys.length}`)
    }
  }
}

// Check that every external store-group marker has its corresponding ledger present!
for (const [key, m] of markersByHash.entries()) {
  if (!ledgersByBackendHash.has(key)) {
    report.ledgers.missing_for_markers++
    report.ledgers.entries.push({ file: `${m.ledger_hash}.sqlite`, ok: false, code: 'STATE_REQUIRED' })
    addBlocker('STATE_REQUIRED', `ledger_missing_for_store_group:${m.backend}:${m.ledger_hash}`)
  }
}

// Read-only inspection of ledger anchors (detect missing ledger files when stateDir was partially wiped).
const anchorDir = join(stateDir, 'ledger-anchors')
for (const name of (await readdir(anchorDir).catch(() => [])).sort()) {
  if (!/^[0-9a-f]{32}\.json$/.test(name)) continue
  const hash = name.slice(0, 32)
  const anchor = readAnchorReadOnly(join(anchorDir, name))
  if (!anchor.ok) {
    addBlocker(anchor.code, `ledger_anchor_error:${name}:${anchor.code}`)
    continue
  }
  if (!seenLedgerHashes.has(hash)) {
    report.ledgers.missing_for_anchors++
    report.ledgers.entries.push({ file: `${hash}.sqlite`, ok: false, code: 'LEDGER_MISSING' })
    addBlocker('LEDGER_MISSING', `ledger_missing:${hash}.sqlite`)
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
      addBlocker('LEGACY_STATE_CORRUPT', `tombstone_corrupt:${name}`)
    } else {
      report.legacy_tombstones.healthy++
      const bucketCount = Object.keys(parsed.superseded).length
      const keyCount = Object.values(parsed.superseded).reduce((sum, list) => sum + list.length, 0)
      report.legacy_tombstones.files.push({ file: name, ok: true, version: parsed.version ?? 1, buckets: bucketCount, keys: keyCount })
    }
  } catch {
    report.legacy_tombstones.corrupt++
    report.legacy_tombstones.files.push({ file: name, ok: false, code: 'LEGACY_STATE_UNREADABLE' })
    addBlocker('LEGACY_STATE_UNREADABLE', `tombstone_unreadable:${name}`)
  }
}

if (report.consistency.blockers.length > 0) {
  report.consistency.status = 'blocked'
  report.consistency.code = firstBlockerCode || 'STATE_IDENTITY_MISMATCH'
  process.exitCode = 1
}

// Derived caches ONLY (recall-index); never includes ledger/, legacy-worktree/, history/, trash/ or store-group markers.
const indexDir = join(stateDir, 'recall-index')
for (const name of (await readdir(indexDir).catch(() => [])).sort()) {
  if (/^[0-9a-f]{32}\.json$/.test(name)) report.derived.legacy_snapshots.push(join(indexDir, name))
  else if (/^[0-9a-f]{32}\.sqlite(-journal)?$/.test(name)) report.derived.catalogs.push(join(indexDir, name))
}
const remove = async paths => { for (const path of paths) { await rm(path, { force: true }); report.removed.push(path) } }
if (values['remove-legacy-snapshots']) await remove(report.derived.legacy_snapshots)
if (values['remove-catalogs']) await remove(report.derived.catalogs)
console.log(JSON.stringify(report, null, 2))
