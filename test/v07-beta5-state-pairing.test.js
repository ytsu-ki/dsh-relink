// P1-A regression suite: unified preflight/startup identity verification, external store-group
// markers, mode separation (inventory / verify-restore / verify-upgrade / snapshot), and
// multi-repo isolation across SQLite and Markdown backends.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { MemoryService } from '../lib/core/service.js'
import { SqliteStore } from '../lib/stores/sqlite-store.js'
import { SecretScanner } from '../lib/core/secrets.js'
import { workspace, memoryService, fact, isolateHome } from './helpers.js'
import { projectScope } from '../lib/core/scope.js'
import { digestHex } from '../lib/core/tokens.js'
import { ledgerFilePath, storeGroupMarkerPath } from '../lib/core/ledger.js'
import { scopeOf, encodeNote } from '../lib/stores/note.js'
import { terms } from '../lib/core/text.js'

const execFileAsync = promisify(execFile)
const migrateScript = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))

async function runMigrate(args, envExtra = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [migrateScript, ...args], {
      env: { ...process.env, ...envExtra },
      timeout: 20000,
    })
    return { code: 0, stdout, stderr, json: JSON.parse(stdout) }
  } catch (error) {
    let json = null
    try { json = JSON.parse(error.stdout ?? '') } catch { /* ignore */ }
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '', json }
  }
}

async function createRepoAndWorktree(dir, name = 'repo', wtName = 'wt1') {
  const mainRepo = join(dir, name)
  const wt = join(dir, wtName)
  await mkdir(join(mainRepo, '.git', 'worktrees', wtName), { recursive: true })
  await mkdir(join(mainRepo, 'src'), { recursive: true })
  await mkdir(join(wt, 'src'), { recursive: true })
  await writeFile(join(mainRepo, '.git', 'worktrees', wtName, 'commondir'), '../..\n')
  await writeFile(join(mainRepo, '.git', 'worktrees', wtName, 'gitdir'), `${join(wt, '.git')}\n`)
  await writeFile(join(wt, '.git'), `gitdir: ${join(mainRepo, '.git', 'worktrees', wtName)}\n`)
  return { mainRepo, wt }
}

function seedLegacySqlite(dbPath, project, key, summary) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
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
    const title = `Legacy ${key}`
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(project, key, 1, title, 'fact', summary, '0.6 seed.', '[]', 's06', Date.now())
    db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)')
      .run(lastInsertRowid, terms(`${key} ${title}`).join(' '), terms(`${summary} 0.6 seed.`).join(' '))
  } finally {
    db.close()
  }
}

async function seedLegacyMd(vault, project, key, summary) {
  const dir = join(vault, 'projects', scopeOf(project), 'facts')
  await mkdir(dir, { recursive: true })
  const title = `Legacy ${key}`
  const raw = encodeNote({
    title, type: 'note', tags: ['dsh', 'verified'],
    dsh_project: project, dsh_key: key, dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 's06',
  }, `# ${title}\n\n## Conclusion\n${summary}\n\n## Evidence\n0.6 seed.\n\n## Search terms\n${terms(`${title} ${summary}`).join(' ')}`)
  await writeFile(join(dir, `${key}.md`), raw, 'utf8')
}

for (const backend of ['sqlite', 'markdown']) {
  test(`P1-A (${backend}): unified preflight and startup pairing checks, stale-era detection, legacy mask protection and snapshot verification`, async t => {
    const home = await isolateHome(t)
    const w = await workspace(t)
    const { mainRepo, wt } = await createRepoAndWorktree(w.dir, `p1a-${backend}`, `wt-${backend}`)
    const mainScope = await projectScope(mainRepo)
    const wtScope = await projectScope(wt)

    // 1. Truly empty store passes --upgrade-source empty, NOT --verify-restore.
    const baseArgs = ['--state-dir', w.state, '--database', w.database, '--backend', backend, ...(backend === 'markdown' ? ['--vault', w.vault] : [])]
    const emptyUp = await runMigrate(['--upgrade-source', 'empty', '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(emptyUp.code, 0)
    assert.equal(emptyUp.json.consistency.ready, true)

    const emptyRestore = await runMigrate(['--verify-restore', '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(emptyRestore.code, 1)
    assert.equal(emptyRestore.json.consistency.ready, false)
    assert.equal(emptyRestore.json.consistency.code, 'STATE_REQUIRED')

    // 2. Seed legacy 0.6 worktree record -> --upgrade-source 0.6 passes cleanly.
    if (backend === 'sqlite') seedLegacySqlite(w.database, wt, 'hist-del-key', 'LEGACY_HIDDEN_SECRET_PHRASE')
    else await seedLegacyMd(w.vault, wt, 'hist-del-key', 'LEGACY_HIDDEN_SECRET_PHRASE')

    const legacyUp = await runMigrate(['--upgrade-source', '0.6', '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(legacyUp.code, 0)
    assert.equal(legacyUp.json.consistency.ready, true)

    // 3. Migrate and delete legacy key under 0.7 -> registers store-group marker outside stateDir.
    const svc = memoryService(t, w, backend)
    const foundLeg = await svc.search(wtScope, 'LEGACY_HIDDEN_SECRET_PHRASE')
    assert.equal(foundLeg.status, 'ok')
    const mig = await svc.save(wtScope, {
      key: 'hist-del-key', title: 'Migrated key', kind: 'fact', summary: 'MIGRATED_V1', evidence: 'e', files: [],
      expected_revision: foundLeg.records[0].revision, expected_revision_token: foundLeg.records[0].revision_token,
    }, 's1')
    assert.equal(mig.outcome, 'COMMITTED')
    await svc.forget(wtScope, 'hist-del-key', mig.revision, mig.revision_token)

    // Save one active record so snapshot captures active data + trash/masks.
    const act1 = await svc.save(mainScope, { ...fact, key: 'active-k', summary: 'ACTIVE_V1' }, 's1')
    assert.equal(act1.outcome, 'COMMITTED')
    await svc.close()

    // 4. Matched control: BOTH mainRepo and linked worktree resolve identically and pass --verify-restore!
    const okMain = await runMigrate(['--verify-restore', '--project', mainRepo, ...baseArgs], { HOME: home })
    const okWt = await runMigrate(['--verify-restore', '--project', wt, ...baseArgs], { HOME: home })
    assert.equal(okMain.code, 0)
    assert.equal(okMain.json.consistency.ready, true)
    assert.equal(okMain.json.restore_verified, true)
    assert.equal(okWt.code, 0)
    assert.equal(okWt.json.consistency.ready, true)
    assert.equal(okWt.json.project_digest, okMain.json.project_digest)

    // Plain inventory NEVER defaults to ready:true.
    const inv = await runMigrate(['--state-dir', w.state, '--database', w.database, ...(backend === 'markdown' ? ['--vault', w.vault] : [])], { HOME: home })
    assert.equal(inv.code, 0)
    assert.equal(inv.json.mode, 'inventory')
    assert.equal(inv.json.restore_verified, false)
    assert.equal(inv.json.consistency.ready, false)

    // 5. Missing stateDir (store only, no stateDir): preflight & startup BOTH refuse, zero state created, no legacy resurrection!
    const missingState = join(w.dir, 'missing-state')
    const pfMissing = await runMigrate(['--verify-restore', '--project', mainRepo, '--state-dir', missingState, '--database', w.database, '--backend', backend, ...(backend === 'markdown' ? ['--vault', w.vault] : [])], { HOME: home })
    assert.equal(pfMissing.code, 1)
    assert.equal(pfMissing.json.consistency.ready, false)
    assert.equal(pfMissing.json.consistency.code, 'STATE_REQUIRED')
    assert.equal(await stat(missingState).then(() => true, () => false), false)

    const svcMissing = memoryService(t, { ...w, state: missingState }, backend)
    const srMissing = await svcMissing.search(wtScope, 'LEGACY_HIDDEN_SECRET_PHRASE')
    assert.equal(srMissing.status, 'unavailable')
    assert.equal(srMissing.diagnostics.code, 'STATE_REQUIRED')
    assert.equal(srMissing.records.length, 0)
    await assert.rejects(svcMissing.save(mainScope, { ...fact, key: 'blocked-save' }, 's'), err => err.code === 'STATE_REQUIRED')
    await svcMissing.close()
    assert.equal(await stat(missingState).then(() => true, () => false), false)

    // 6. Existing empty stateDir (both ledger/ and ledger-anchors/ missing): preflight & startup BOTH refuse, zero resurrection!
    const emptyState = join(w.dir, 'empty-state')
    await mkdir(emptyState, { recursive: true })
    const pfEmpty = await runMigrate(['--verify-restore', '--project', mainRepo, '--state-dir', emptyState, '--database', w.database, '--backend', backend, ...(backend === 'markdown' ? ['--vault', w.vault] : [])], { HOME: home })
    assert.equal(pfEmpty.code, 1)
    assert.equal(pfEmpty.json.consistency.ready, false)
    assert.equal(pfEmpty.json.consistency.code, 'STATE_REQUIRED')
    const svcEmpty = memoryService(t, { ...w, state: emptyState }, backend)
    const srEmpty = await svcEmpty.search(wtScope, 'LEGACY_HIDDEN_SECRET_PHRASE')
    assert.equal(srEmpty.status, 'unavailable')
    assert.equal(srEmpty.diagnostics.code, 'STATE_REQUIRED')
    await svcEmpty.close()

    // 7. Backend mismatch: preflight & startup reject with STATE_IDENTITY_MISMATCH.
    const wrongBackend = backend === 'sqlite' ? 'markdown' : 'sqlite'
    const pfWrongBk = await runMigrate(['--verify-restore', '--project', mainRepo, '--state-dir', w.state, '--database', w.database, '--vault', w.vault, '--backend', wrongBackend], { HOME: home })
    assert.equal(pfWrongBk.code, 1)
    assert.equal(pfWrongBk.json.consistency.ready, false)
    assert.equal(pfWrongBk.json.consistency.code, 'STATE_IDENTITY_MISMATCH')

    // 8. Moved/copied store at a different path paired with original stateDir -> STATE_IDENTITY_MISMATCH in BOTH preflight and startup!
    const movedStore = backend === 'sqlite' ? join(w.dir, 'moved', 'mem.sqlite') : join(w.dir, 'moved-vault')
    await mkdir(dirname(movedStore), { recursive: true })
    await cp(backend === 'sqlite' ? w.database : w.vault, movedStore, { recursive: true })
    const pfMoved = await runMigrate([
      '--verify-restore', '--project', mainRepo, '--state-dir', w.state, '--backend', backend,
      '--database', backend === 'sqlite' ? movedStore : w.database,
      ...(backend === 'markdown' ? ['--vault', movedStore] : []),
    ], { HOME: home })
    assert.equal(pfMoved.code, 1)
    assert.equal(pfMoved.json.consistency.ready, false)
    assert.equal(pfMoved.json.consistency.code, 'STATE_IDENTITY_MISMATCH')
    const svcMoved = memoryService(t, { ...w, ...(backend === 'sqlite' ? { database: movedStore } : { vault: movedStore }) }, backend)
    const srMoved = await svcMoved.search(mainScope, 'active-k')
    assert.equal(srMoved.status, 'unavailable')
    assert.equal(srMoved.diagnostics.code, 'STATE_IDENTITY_MISMATCH')
    await svcMoved.close()

    // 9. Foreign repo paired with copied ledger renamed to foreign repo's hash -> STATE_IDENTITY_MISMATCH!
    const foreignDir = join(w.dir, 'foreign-parent', `p1a-${backend}`)
    await mkdir(join(foreignDir, '.git'), { recursive: true })
    const foreignState = join(w.dir, 'foreign-state')
    await mkdir(join(foreignState, 'ledger'), { recursive: true })
    await cp(ledgerFilePath(w.state, mainRepo), ledgerFilePath(foreignState, foreignDir))
    const pfForeign = await runMigrate([
      '--verify-restore', '--project', foreignDir, '--state-dir', foreignState, '--database', w.database, '--backend', backend,
      ...(backend === 'markdown' ? ['--vault', w.vault] : []),
    ], { HOME: home })
    assert.equal(pfForeign.code, 1)
    assert.equal(pfForeign.json.consistency.ready, false)
    assert.equal(pfForeign.json.consistency.code, 'STATE_IDENTITY_MISMATCH')

    // 10. Create verifiable snapshot manifest -> verify passes; tamper / drop member -> BACKUP_INCOMPLETE!
    const snapPath = join(w.dir, `snap-${backend}.json`)
    const snapCreate = await runMigrate(['--create-snapshot', snapPath, '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(snapCreate.code, 0)
    assert.equal(snapCreate.json.consistency.ready, true)

    const snapVerifyOk = await runMigrate(['--verify-snapshot', snapPath, '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(snapVerifyOk.code, 0)
    assert.equal(snapVerifyOk.json.consistency.ready, true)
    assert.equal(snapVerifyOk.json.restore_verified, true)

    // Tamper manifest member digest -> BACKUP_INCOMPLETE
    const tamperedSnap = join(w.dir, `snap-tampered-${backend}.json`)
    const snapObj = JSON.parse(await readFile(snapPath, 'utf8'))
    snapObj.members[0].sha256 = '0'.repeat(64)
    await writeFile(tamperedSnap, JSON.stringify(snapObj, null, 2))
    const snapTamperRes = await runMigrate(['--verify-snapshot', tamperedSnap, '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(snapTamperRes.code, 1)
    assert.equal(snapTamperRes.json.consistency.ready, false)
    assert.equal(snapTamperRes.json.consistency.code, 'BACKUP_INCOMPLETE')

    // 11. Stale-era ledger at the EXACT SAME path!
    // Backup current stateDir -> perform another write -> restore OLD ledger to the SAME stateDir path!
    const oldStateCopy = join(w.dir, 'old-era-state')
    await cp(w.state, oldStateCopy, { recursive: true })
    const svcAdv = memoryService(t, w, backend)
    const act2 = await svcAdv.save(mainScope, {
      ...fact, key: 'active-k', summary: 'ACTIVE_V2',
      expected_revision: act1.revision, expected_revision_token: act1.revision_token,
    }, 's2')
    assert.equal(act2.outcome, 'COMMITTED')
    await svcAdv.close()

    // Replace stateDir with old-era snapshot at the SAME path!
    await rm(w.state, { recursive: true, force: true })
    await cp(oldStateCopy, w.state, { recursive: true })
    const pfStale = await runMigrate(['--verify-restore', '--project', mainRepo, ...baseArgs], { HOME: home })
    assert.equal(pfStale.code, 1)
    assert.equal(pfStale.json.consistency.ready, false)
    assert.equal(pfStale.json.consistency.code, 'STATE_IDENTITY_MISMATCH')
    const svcStale = memoryService(t, w, backend)
    const srStale = await svcStale.search(mainScope, 'active-k')
    assert.equal(srStale.status, 'unavailable')
    assert.equal(srStale.diagnostics.code, 'STATE_IDENTITY_MISMATCH')
    await svcStale.close()
  })
}

test('P1-A: corrupt ledger or marker in Repo A never breaks independent Repo B sharing the same SQLite DB and stateDir', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const repoA = join(w.dir, 'iso-a')
  const repoB = join(w.dir, 'iso-b')
  await mkdir(join(repoA, '.git'), { recursive: true })
  await mkdir(join(repoB, '.git'), { recursive: true })
  const scopeA = await projectScope(repoA)
  const scopeB = await projectScope(repoB)

  const svc = memoryService(t, w, 'sqlite')
  await svc.save(scopeA, { ...fact, key: 'ka', summary: 'REPO_A_FACT' }, 's')
  await svc.save(scopeB, { ...fact, key: 'kb', summary: 'REPO_B_FACT' }, 's')
  await svc.close()

  // Corrupt ONLY Repo A's ledger & marker.
  await writeFile(ledgerFilePath(w.state, repoA), 'corrupted-bytes')
  const markerA = storeGroupMarkerPath({ backend: 'sqlite', storePath: w.database, canonicalProject: repoA })
  await writeFile(markerA, '{bad-json')

  const svc2 = memoryService(t, w, 'sqlite')
  const resA = await svc2.search(scopeA, 'REPO_A_FACT')
  const resB = await svc2.search(scopeB, 'REPO_B_FACT')
  assert.equal(resA.status, 'unavailable')
  assert.equal(resB.status, 'ok')
  assert.equal(resB.records[0].key, 'kb')
  await svc2.close()

  const pfA = await runMigrate(['--verify-restore', '--project', repoA, '--state-dir', w.state, '--database', w.database, '--backend', 'sqlite'], { HOME: home })
  const pfB = await runMigrate(['--verify-restore', '--project', repoB, '--state-dir', w.state, '--database', w.database, '--backend', 'sqlite'], { HOME: home })
  assert.equal(pfA.code, 1)
  assert.equal(pfA.json.consistency.ready, false)
  assert.equal(pfB.code, 0)
  assert.equal(pfB.json.consistency.ready, true)
})

test('P1-A: pending operation causes preflight to fail non-zero without reconciling or mutating disk', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const { mainRepo } = await createRepoAndWorktree(w.dir, 'p1a-pend', 'wt-pend')
  const mainScope = await projectScope(mainRepo)

  let stopped = false
  const svc = new MemoryService({
    scanner: new SecretScanner(''),
    sqlite: () => new SqliteStore(w.database),
    sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
    stateDir: w.state,
    onLedgerPhase: phase => {
      if (phase === 'after-prepare-before-publish') {
        stopped = true
        throw Object.assign(new Error('simulated stop'), { code: 'SIM_STOP' })
      }
    },
  })
  await assert.rejects(svc.save(mainScope, { ...fact, key: 'pend-k', operation_id: 'op-pend-preflight-1' }, 's'), /simulated stop/)
  assert.equal(stopped, true)
  await svc.close()

  const lp = ledgerFilePath(w.state, mainRepo)
  const beforeBytes = await readFile(lp)
  const pf = await runMigrate(['--verify-restore', '--project', mainRepo, '--state-dir', w.state, '--database', w.database, '--backend', 'sqlite'], { HOME: home })
  assert.equal(pf.code, 1)
  assert.equal(pf.json.consistency.ready, false)
  assert.equal(pf.json.consistency.code, 'PENDING_OPERATION')
  assert.deepEqual(await readFile(lp), beforeBytes, 'read-only preflight must never mutate or advance pending operations')
})

test('P1-A: unreadable ledger fails closed without creating state', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const { mainRepo } = await createRepoAndWorktree(w.dir, 'p1a-unr', 'wt-unr')
  const mainScope = await projectScope(mainRepo)
  const svc = memoryService(t, w, 'sqlite')
  await svc.save(mainScope, { ...fact, key: 'unr-k' }, 's')
  await svc.close()

  const lp = ledgerFilePath(w.state, mainRepo)
  await chmod(lp, 0o000)
  t.after(() => chmod(lp, 0o600).catch(() => {}))

  const pf = await runMigrate(['--verify-restore', '--project', mainRepo, '--state-dir', w.state, '--database', w.database, '--backend', 'sqlite'], { HOME: home })
  assert.equal(pf.code, 1)
  assert.equal(pf.json.consistency.ready, false)
  assert.equal(pf.json.consistency.code, 'LEDGER_UNREADABLE')
  const svc2 = memoryService(t, w, 'sqlite')
  const sr = await svc2.search(mainScope, 'unr-k')
  assert.equal(sr.status, 'unavailable')
  assert.equal(sr.diagnostics.code, 'LEDGER_UNREADABLE')
  await svc2.close()
  assert(digestHex(mainRepo).length === 64)
})
