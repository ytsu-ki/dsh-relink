// Upgrade and rollback: 0.5.x/0.6.x data is read in place, original files keep exact SHA-256
// hashes, written data stays readable after downgrade, and derived indexes stay clean.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { workspace, memoryService, isolateHome, fact, cleanup } from './helpers.js'
import { terms } from '../lib/core/text.js'
import { encodeNote, scopeOf } from '../lib/stores/note.js'
import { recallProjection, recallMessage } from '../lib/dsh/recall.js'

const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')

/** The exact 0.5.x / 0.6.x schema and row format, written without any 0.7.0 code. */
function legacyDatabase(path, project) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
    summary TEXT NOT NULL, evidence TEXT NOT NULL, files TEXT NOT NULL, source_session TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project, key));
    CREATE VIRTUAL TABLE memory_fts USING fts5(title, body); PRAGMA user_version=1;`)
  const row = { key: 'legacy-cache', title: 'Legacy cache invalidation rule', summary: 'Invalidate the product cache after price imports.', evidence: 'Import job log from the 0.6.x era.' }
  const { lastInsertRowid } = db.prepare('INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(project, row.key, 3, row.title, 'fact', row.summary, row.evidence, '[]', 'old-session', Date.now())
  db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)').run(lastInsertRowid, terms(`${row.key} ${row.title}`).join(' '), terms(`${row.summary} ${row.evidence}`).join(' '))
  db.close()
}

test('a 0.5.x/0.6.x SQLite database is used in place and new writes stay rollback-compatible', async t => {
  const w = await workspace(t)
  legacyDatabase(w.database, w.project)
  const service = memoryService(t, w, 'sqlite')
  const [legacy] = (await service.search(w.project, 'product cache invalidation after price imports')).records
  assert.equal(legacy.key, 'legacy-cache'); assert.equal(legacy.revision, 3)
  assert(typeof legacy.revision_token === 'string' && legacy.revision_token.startsWith('rt1.'))
  await assert.rejects(service.save(w.project, { key: 'legacy-cache', title: 'Legacy cache invalidation rule', kind: 'fact', summary: 'No token.', evidence: 'Fail.', files: [], expected_revision: 3 }, 'new-session'), error => error.code === 'REVISION_TOKEN_REQUIRED')
  await service.save(w.project, { key: 'legacy-cache', title: 'Legacy cache invalidation rule', kind: 'fact', summary: 'Invalidate the product cache after price and stock imports.', evidence: 'Updated import job log.', files: [], expected_revision: 3, expected_revision_token: legacy.revision_token }, 'new-session')
  await service.save(w.project, fact, 'new-session')
  await service.close()
  const db = new DatabaseSync(w.database, { readOnly: true })
  cleanup(t, () => db.close())
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memories WHERE project=?').get(w.project).n, 2)
  // The 0.5.x/0.6.x query: quoted legacy terms joined with OR over memory_fts.
  const legacyQuery = query => db.prepare('SELECT m.key FROM memory_fts f JOIN memories m ON m.id=f.rowid WHERE memory_fts MATCH ? AND m.project=?')
    .all(terms(query).map(term => `"${term}"`).join(' OR '), w.project).map(row => row.key)
  assert(legacyQuery('stock imports').includes('legacy-cache'))
  assert(legacyQuery('cookie overlay').includes('viewport-check'))
})

test('0.5.x/0.6.x Markdown notes, journals and Orama snapshots are read and left byte-identical', async t => {
  const w = await workspace(t)
  const folder = join(w.vault, 'projects', scopeOf(w.project))
  await mkdir(join(folder, 'facts'), { recursive: true }); await mkdir(join(folder, 'journal'), { recursive: true })
  const oldFact = join(folder, 'facts', 'old-fact.md')
  await writeFile(oldFact, encodeNote({ title: 'Old platypus deployment rule', type: 'note', tags: ['dsh', 'verified'], dsh_project: w.project, dsh_key: 'old-fact', dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 'old' }, '# Old platypus deployment rule\n\n## \u7ed3\u8bba\nDeploy platypus services after the schema check.\n\n## \u8bc1\u636e\nOld release log.\n\n## \u68c0\u7d22\u8bcd\nplatypus deploy'))
  const oldJournal = join(folder, 'journal', '0123456789abcdef-1.md')
  await writeFile(oldJournal, encodeNote({ title: 'Check platypus deployment', type: 'note', tags: ['dsh', 'task-record', 'completed'], dsh_project: w.project, dsh_status: 'completed', dsh_updated_at: Date.now(), dsh_source_session: 'old' },
    '# Check platypus deployment\n\nTask status: completed. This task record has not been independently verified and must not be treated as verified evidence.\n\n## Request\nCheck platypus deployment\n\n## Final reply\nDeployed platypus after the schema check.'))
  const snapshot = join(w.state, 'recall-index', `${'a'.repeat(32)}.json`)
  await mkdir(join(w.state, 'recall-index'), { recursive: true }); await writeFile(snapshot, '{"version":1,"entries":[]}')
  const hashes = await Promise.all([oldFact, oldJournal, snapshot].map(sha))

  const service = memoryService(t, w, 'markdown')
  const found = await service.search(w.project, 'platypus deployment schema check')
  assert.deepEqual(found.records.map(r => [r.key, r.status]), [['old-fact', 'verified'], ['0123456789abcdef-1', 'completed']])
  assert.equal(found.records[0].summary, 'Deploy platypus services after the schema check.')
  // Automatic recall (`maxTaskRecords: 0`) excludes the legacy unverified journal.
  const autoOnly = await service.search(w.project, 'platypus deployment schema check', { maxTaskRecords: 0 })
  assert.deepEqual(autoOnly.records.map(r => r.key), ['old-fact'])
  assert.deepEqual(await Promise.all([oldFact, oldJournal, snapshot].map(sha)), hashes, 'no 0.5.x/0.6.x file is rewritten')
})

test('recall messages persisted by 0.5.x/0.6.x sessions are recognized and superseded after upgrade', () => {
  let state = recallProjection.init()
  state = recallProjection.apply(state, { type: 'user/message', seq: 4, data: { source: { kind: 'dsh-memory-team', form: 'context' }, content: [] } })
  assert.deepEqual(state.last, { digest: 'legacy', records: 1, status: 'ok' })
  const message = recallMessage({ project: '/p', result: { status: 'no-match', records: [], diagnostics: {} }, last: state.last, budget: 6000 })
  assert.match(message.text, /no matching current records/)
  state = recallProjection.apply(state, { type: 'compaction/end', seq: 5, data: {} })
  assert.equal(state.last, null, 'compaction forgets what was recalled')
  assert.equal(recallMessage({ project: '/p', result: { status: 'no-match', records: [], diagnostics: {} }, last: state.last, budget: 6000 }), null, 'no-match after compaction stays silent')
  assert.equal(recallProjection.apply(state, { type: 'user/message', seq: 6, data: null }), state)
})

test('upgrade, concurrent external edit, interrupt recovery and downgrade preserve file hashes and record counts', async t => {
  const w = await workspace(t)
  legacyDatabase(w.database, w.project)
  const folder = join(w.vault, 'projects', scopeOf(w.project))
  await mkdir(join(folder, 'facts'), { recursive: true })
  const legacyNote = join(folder, 'facts', 'legacy-note.md')
  await writeFile(legacyNote, encodeNote({
    title: 'Legacy walrus rule', type: 'note', tags: ['dsh', 'verified'], dsh_project: w.project,
    dsh_key: 'legacy-note', dsh_kind: 'fact', dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: '0.6',
  }, '# Legacy walrus rule\n\n## Conclusion\nOriginal walrus conclusion.\n\n## Evidence\nOriginal 0.6 evidence.\n\n## Search terms\nwalrus'))
  const originalNoteHash = await sha(legacyNote)

  // Read-only inspection leaves original files and DB byte-identical.
  const dbHashBefore = await sha(w.database)
  const roSqlite = memoryService(t, w, 'sqlite', { readOnly: true })
  assert.equal((await roSqlite.search(w.project, 'legacy-cache')).records.length, 1)
  await roSqlite.close()
  assert.equal(await sha(w.database), dbHashBefore, 'read-only SQLite inspection does not modify DB bytes')

  const roMd = memoryService(t, w, 'markdown', { readOnly: true })
  assert.equal((await roMd.search(w.project, 'legacy-note')).records[0].key, 'legacy-note')
  await roMd.close()
  assert.equal(await sha(legacyNote), originalNoteHash, 'read-only Markdown inspection does not modify note bytes')

  // Writable upgrade: concurrent external edit triggers REVISION_CONFLICT instead of clobbering.
  const rwMd = memoryService(t, w, 'markdown')
  const current = (await rwMd.search(w.project, 'legacy-note')).records[0]
  await writeFile(legacyNote, (await readFile(legacyNote, 'utf8')).replace('Original walrus conclusion.', 'External editor walrus update.'))
  const editedHash = await sha(legacyNote)
  await assert.rejects(
    rwMd.save(w.project, { key: 'legacy-note', title: 'Legacy walrus rule', kind: 'fact', summary: 'Stale plugin overwrite.', evidence: 'Stale.', files: [], expected_revision: current.revision }, 's'),
    error => error.code === 'REVISION_TOKEN_REQUIRED',
  )
  await assert.rejects(
    rwMd.save(w.project, { key: 'legacy-note', title: 'Legacy walrus rule', kind: 'fact', summary: 'Stale plugin overwrite.', evidence: 'Stale.', files: [], expected_revision: current.revision, expected_revision_token: current.revision_token }, 's'),
    error => error.code === 'REVISION_CONFLICT',
  )
  assert.equal(await sha(legacyNote), editedHash, 'rejected concurrent save preserves external edit byte-for-byte')

  // Aborted save leaves no partial note; next read sees intact external edit (and any unmasked canonical SQLite copy).
  const aborted = AbortSignal.abort(new Error('interrupted'))
  await assert.rejects(rwMd.save(w.project, { ...fact, key: 'interrupted-save' }, 's', aborted), /interrupted/)
  const afterAbort = await rwMd.search(w.project, '')
  assert.deepEqual(afterAbort.records.map(r => r.key).sort(), ['legacy-cache', 'legacy-note'])
  assert.match(afterAbort.records.find(r => r.key === 'legacy-note').summary, /External editor walrus update/)
  await rwMd.close()
})

test('the migration helper reports data and removes only the derived files it is asked to', async t => {
  const home = await isolateHome(t), w = await workspace(t)
  legacyDatabase(w.database, w.project)
  const service = memoryService(t, w, 'markdown')
  await service.save(w.project, fact, 's'); await service.search(w.project, 'viewport-check'); await service.close()
  const snapshot = join(w.state, 'recall-index', `${'b'.repeat(32)}.json`)
  await writeFile(snapshot, '{}')
  const script = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [script, '--state-dir', w.state, '--database', w.database, '--vault', w.vault, ...args], { env: { ...process.env, HOME: home } })).stdout)
  const report = await run()
  assert.equal(report.database.records, 1); assert.equal(report.database.user_version, 1)
  assert.deepEqual(report.vault.notes, { facts: 1, journal: 0 })
  assert.equal(report.ledgers.protected_from_cleanup, true)
  assert.equal(report.ledgers.healthy, 1)
  assert.equal(report.mode, 'inventory')
  assert.equal(report.restore_verified, false)
  assert.equal(report.consistency.ready, false)
  const verified = await run('--verify-restore', '--project', w.project, '--backend', 'markdown')
  assert.equal(verified.restore_verified, true)
  assert.equal(verified.consistency.ready, true)
  assert.deepEqual(report.derived.legacy_snapshots, [snapshot]); assert.equal(report.derived.catalogs.length, 1)
  assert.deepEqual(report.removed, [])
  const cleaned = await run('--remove-legacy-snapshots')
  assert.deepEqual(cleaned.removed, [snapshot])
  assert.deepEqual((await readdir(join(w.state, 'recall-index'))).filter(name => name.endsWith('.json')), [])
  assert.equal((await run()).derived.catalogs.length, 1, 'catalogs stay unless explicitly removed')
  await run('--remove-catalogs')
  assert.equal((await run()).ledgers.healthy, 1, 'operation ledger is never removed by derived cleanup flags')
  const reopened = memoryService(t, w, 'markdown')
  assert.equal((await reopened.search(w.project, 'viewport-check')).records[0].key, 'viewport-check', 'removed catalogs are rebuilt from Markdown')
})

// Real rollback round-trip against the 0.6.0-beta.2 baseline service modules when DSH_RELINK_BASELINE_DIR is set.
const baselineDir = process.env.DSH_RELINK_BASELINE_DIR
test('real 0.6.0-beta.2 <-> 0.7.0 rollback round trip on shared SQLite and Markdown stores', {
  skip: !baselineDir && 'Set DSH_RELINK_BASELINE_DIR to a 0.6.0-beta.2 checkout directory', timeout: 30000,
}, async t => {
  const w = await workspace(t)
  const baseUrl = pathToFileURL(baselineDir).href.replace(/\/$/, '')
  const { MemoryService: OldService } = await import(`${baseUrl}/lib/core/service.js`)
  const { SecretScanner: OldScanner } = await import(`${baseUrl}/lib/core/secrets.js`)
  const { SqliteStore: OldSqlite } = await import(`${baseUrl}/lib/stores/sqlite-store.js`)
  const { MarkdownStore: OldMarkdown } = await import(`${baseUrl}/lib/stores/markdown-store.js`)

  // 1. Create 0.6.0-beta.2 data in both SQLite and Markdown.
  const oldScanner = new OldScanner()
  const oldSvc = new OldService({
    scanner: oldScanner,
    sqlite: () => new OldSqlite(w.database),
    markdown: () => new OldMarkdown({ root: w.vault, stateDir: w.state, scanner: oldScanner }),
    markdownProject: w.other,
  })
  const sqliteRec = { key: 'rollback-sqlite', title: 'Rollback sqlite kingfisher', kind: 'fact', summary: 'Kingfisher rollback evidence in SQLite.', evidence: 'Created by 0.6.0-beta.2.', files: [] }
  const mdRec = { key: 'rollback-markdown', title: 'Rollback markdown heron', kind: 'fact', summary: 'Heron rollback evidence in Markdown.', evidence: 'Created by 0.6.0-beta.2.', files: [] }
  await oldSvc.save(w.project, sqliteRec, 's06')
  const savedMd = await oldSvc.save(w.other, mdRec, 's06')
  const mdHashBeforeUpgrade = await sha(savedMd.path)
  await oldSvc.close(); oldScanner.close()

  // 2. Upgrade to 0.7.0: read 0.6 data untouched, then add new records.
  const newSqlite = memoryService(t, w, 'sqlite')
  const newMd = memoryService(t, w, 'markdown')
  const gotSqlite = (await newSqlite.search(w.project, 'kingfisher rollback')).records[0]
  assert.equal(gotSqlite.key, 'rollback-sqlite'); assert.equal(gotSqlite.revision, 1)
  const gotMd = (await newMd.search(w.other, 'heron rollback')).records[0]
  assert.equal(gotMd.key, 'rollback-markdown')
  assert.equal(await sha(savedMd.path), mdHashBeforeUpgrade, '0.7.0 read never mutates 0.6.0 Markdown file')
  await newSqlite.save(w.project, { key: 'from-v07', title: 'New v07 osprey', kind: 'fact', summary: 'Osprey record created by 0.7.0.', evidence: 'Upgrade step.', files: [] }, 's07')
  await newMd.save(w.other, { key: 'from-v07-md', title: 'New v07 bittern', kind: 'fact', summary: 'Bittern note created by 0.7.0.', evidence: 'Upgrade step.', files: [] }, 's07')
  await newSqlite.close(); await newMd.close()

  // 3. Roll back to 0.6.0-beta.2: reads both original and 0.7.0-written records and updates them cleanly.
  const rbScanner = new OldScanner()
  const rbSvc = new OldService({
    scanner: rbScanner,
    sqlite: () => new OldSqlite(w.database),
    markdown: () => new OldMarkdown({ root: w.vault, stateDir: w.state, scanner: rbScanner }),
    markdownProject: w.other,
  })
  const rbSqliteList = (await rbSvc.search(w.project, '')).records.map(r => r.key).sort()
  assert.deepEqual(rbSqliteList, ['from-v07', 'rollback-sqlite'])
  const rbMdList = (await rbSvc.search(w.other, '')).records.map(r => r.key).sort()
  assert.deepEqual(rbMdList, ['from-v07-md', 'rollback-markdown'])
  const rbOsprey = (await rbSvc.search(w.project, 'osprey')).records[0]
  assert.equal(rbOsprey.key, 'from-v07')
  await rbSvc.save(w.project, { ...sqliteRec, summary: 'Kingfisher updated after rollback to 0.6.', expected_revision: 1 }, 's06-rb')
  await rbSvc.close(); rbScanner.close()

  // 4. Re-upgrade to 0.7.0: sees the rollback update cleanly.
  const reUp = memoryService(t, w, 'sqlite')
  const latest = (await reUp.search(w.project, 'kingfisher rollback')).records[0]
  assert.match(latest.summary, /updated after rollback to 0\.6/)
  assert.equal(latest.revision, 2)
})

test('real git worktree upgrade preserves legacy 0.6.x worktree records across SQLite, Markdown and knowledgeProject configs', async t => {
  const w = await workspace(t)
  const git = (args, cwd) => promisify(execFile)('git', args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
  })
  const mainRepo = join(w.dir, 'real-main')
  const wtDir = join(w.dir, 'real-wt-feat')
  await mkdir(mainRepo, { recursive: true })
  await git(['init', '-b', 'main'], mainRepo)
  await writeFile(join(mainRepo, 'README.md'), 'main\n')
  await git(['add', 'README.md'], mainRepo)
  await git(['commit', '-m', 'init'], mainRepo)
  await git(['worktree', 'add', '-b', 'feat', wtDir], mainRepo)

  const { projectScope } = await import('../lib/core/scope.js')
  const wtScope = await projectScope(wtDir)
  assert.equal(wtScope.source, 'git-worktree')
  assert.equal(wtScope.project, mainRepo)
  assert.equal(wtScope.checkoutDir, wtDir)

  // A. Legacy 0.6.x SQLite record saved under wtDir (0.6.x resolved worktrees to their checkoutDir).
  legacyDatabase(w.database, wtDir)
  const dbHashBeforeRo = await sha(w.database)
  const roSqlite = memoryService(t, w, 'sqlite', { readOnly: true })
  const roSqliteFound = await roSqlite.search(wtScope, 'product cache invalidation after price imports')
  assert.equal(roSqliteFound.status, 'ok', 'upgraded worktree must find legacy SQLite record instead of no-match')
  assert.equal(roSqliteFound.records[0].key, 'legacy-cache')
  assert.equal(roSqliteFound.diagnostics.legacy_worktree_records, 1)
  await roSqlite.close()
  assert.equal(await sha(w.database), dbHashBeforeRo, 'readOnly lookup of legacy worktree SQLite keeps bytes identical')

  // Updating the legacy SQLite record with its revision + token migrates cleanly into mainRepo.
  const rwSqlite = memoryService(t, w, 'sqlite')
  await assert.rejects(rwSqlite.save(wtScope, {
    key: 'legacy-cache', title: 'Legacy cache invalidation rule', kind: 'fact',
    summary: 'Blind create must not clobber legacy.', evidence: 'Fail.', files: [],
  }, 'v07-wt'), error => error.code === 'REVISION_CONFLICT')
  const updated = await rwSqlite.save(wtScope, {
    key: 'legacy-cache', title: 'Legacy cache invalidation rule', kind: 'fact',
    summary: 'Updated from worktree after 0.7 upgrade.', evidence: 'Worktree upgrade.', files: [],
    expected_revision: roSqliteFound.records[0].revision,
    expected_revision_token: roSqliteFound.records[0].revision_token,
  }, 'v07-wt')
  assert.equal(updated.revision, 1)
  assert(typeof updated.revision_token === 'string' && updated.revision_token !== roSqliteFound.records[0].revision_token)
  // Old legacy token cannot overwrite or delete the newly migrated generation.
  await assert.rejects(rwSqlite.save(wtScope, {
    key: 'legacy-cache', title: 'Stale legacy token', kind: 'fact',
    summary: 'Must reject.', evidence: 'Fail.', files: [],
    expected_revision: roSqliteFound.records[0].revision,
    expected_revision_token: roSqliteFound.records[0].revision_token,
  }, 'v07-wt'), error => error.code === 'REVISION_CONFLICT')
  const afterUpdate = await rwSqlite.search(wtScope, 'Updated from worktree after 0.7 upgrade')
  assert.equal(afterUpdate.status, 'ok')
  assert.equal(afterUpdate.records.length, 1)
  assert.equal(afterUpdate.diagnostics.legacy_worktree_records, undefined, 'primary record shadows legacy copy')
  await rwSqlite.close()

  // B. Legacy 0.6.x Markdown vault record saved under wtDir + knowledgeProject pointing at wtDir.
  const legacyMdFolder = join(w.vault, 'projects', scopeOf(wtDir), 'facts')
  await mkdir(legacyMdFolder, { recursive: true })
  const legacyMdPath = join(legacyMdFolder, 'wt-legacy-note.md')
  await writeFile(legacyMdPath, encodeNote({
    title: 'Legacy worktree osprey check', type: 'note', tags: ['dsh', 'verified'],
    dsh_project: wtDir, dsh_key: 'wt-legacy-note', dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: '0.6-wt',
  }, '# Legacy worktree osprey check\n\n## Conclusion\nOsprey rule recorded in 0.6 worktree.\n\n## Evidence\n0.6 log.\n\n## Search terms\nosprey worktree'))
  const legacyMdHash = await sha(legacyMdPath)

  // knowledgeProject configured to wtDir resolves to canonical mainRepo so BOTH main and worktree route to Markdown.
  const mdState = join(w.dir, 'md-pinned-state')
  const mdDb = join(w.dir, 'md-pinned-unused.sqlite')
  const pinnedToWt = memoryService(t, { ...w, state: mdState, database: mdDb }, 'markdown', { markdownProject: wtDir })
  const mainScope = await projectScope(mainRepo)
  assert.equal(pinnedToWt.usesMarkdown(wtScope), true, 'knowledgeProject=wtDir must stay on Markdown backend')
  assert.equal(pinnedToWt.usesMarkdown(mainScope), true, 'knowledgeProject=wtDir resolves to canonical mainRepo so main checkout also routes to Markdown')
  const mdFound = await pinnedToWt.search(wtScope, 'osprey rule worktree')
  assert.equal(mdFound.status, 'ok')
  assert.equal(mdFound.diagnostics.backend, 'markdown')
  assert.equal(mdFound.diagnostics.legacy_worktree_records, 1)
  assert.equal(mdFound.records[0].key, 'wt-legacy-note')
  assert.equal(await sha(legacyMdPath), legacyMdHash, 'reading legacy worktree Markdown never mutates original file')
  // Forget requires current revision_token and removes the legacy worktree Markdown note safely into trash.
  await assert.rejects(pinnedToWt.forget(wtScope, 'wt-legacy-note', mdFound.records[0].revision), error => error.code === 'REVISION_TOKEN_REQUIRED')
  const forgotten = await pinnedToWt.forget(wtScope, 'wt-legacy-note', mdFound.records[0].revision, mdFound.records[0].revision_token)
  assert.equal(forgotten.forgotten, 'wt-legacy-note')
  assert.equal((await pinnedToWt.search(wtScope, 'osprey rule worktree')).status, 'no-match')
  await pinnedToWt.close()

  // C. Cross-backend case: knowledgeProject points to mainRepo, while 0.6.x saved wtDir into SQLite.
  const crossDb = join(w.dir, 'cross-legacy.sqlite')
  const crossVault = join(w.dir, 'cross-vault')
  await mkdir(crossVault, { recursive: true })
  const crossState = join(w.dir, 'cross-state')
  legacyDatabase(crossDb, wtDir)
  const crossSvc = memoryService(t, { ...w, database: crossDb, vault: crossVault, state: crossState }, 'markdown', { markdownProject: mainRepo })
  const crossFound = await crossSvc.search(wtScope, 'product cache invalidation after price imports')
  assert.equal(crossFound.status, 'ok', 'cross-backend worktree finds legacy 0.6 SQLite record when mainRepo uses Markdown')
  assert.equal(crossFound.diagnostics.backend, 'markdown')
  assert.equal(crossFound.diagnostics.legacy_worktree_backend, 'sqlite')
  assert.equal(crossFound.records[0].key, 'legacy-cache')
  await crossSvc.close()

  // D. Brand-new worktree with zero legacy data creates NO extra catalog file for its checkoutDir.
  const cleanWt = join(w.dir, 'real-wt-clean')
  await git(['worktree', 'add', '-b', 'clean-wt', cleanWt], mainRepo)
  const cleanScope = await projectScope(cleanWt)
  const cleanVault = join(w.dir, 'clean-wt-vault')
  await mkdir(cleanVault, { recursive: true })
  const cleanState = join(w.dir, 'clean-wt-state')
  const cleanSvc = memoryService(t, { ...w, vault: cleanVault, state: cleanState }, 'markdown')
  await cleanSvc.search(cleanScope, 'anything')
  const catalogs = (await readdir(join(cleanState, 'recall-index'))).filter(f => f.endsWith('.sqlite'))
  assert.equal(catalogs.length, 1, 'only mainRepo catalog is created; empty worktree does not spawn a second catalog')
  await cleanSvc.close()

  // E. If DSH_RELINK_BASELINE_DIR is provided, verify real 0.6.0-beta.2 -> 0.7.0 worktree read + rollback.
  if (baselineDir) {
    const baseUrl = pathToFileURL(baselineDir).href.replace(/\/$/, '')
    const { projectRoot: oldProjectRoot } = await import(`${baseUrl}/lib/core/scope.js`)
    const { MemoryService: OldService } = await import(`${baseUrl}/lib/core/service.js`)
    const { SecretScanner: OldScanner } = await import(`${baseUrl}/lib/core/secrets.js`)
    const { SqliteStore: OldSqlite } = await import(`${baseUrl}/lib/stores/sqlite-store.js`)
    const { MarkdownStore: OldMarkdown } = await import(`${baseUrl}/lib/stores/markdown-store.js`)

    const oldProject = await oldProjectRoot(cleanWt)
    assert.equal(oldProject, cleanWt, '0.6.0-beta.2 resolved linked worktree to checkoutDir')
    const rtDb = join(w.dir, 'real-wt-rt.sqlite')
    const rtVault = join(w.dir, 'real-wt-rt-vault')
    const rtState = join(w.dir, 'real-wt-rt-state')
    await mkdir(rtVault, { recursive: true })
    const oldScanner = new OldScanner()
    const oldSql = new OldService({ scanner: oldScanner, sqlite: () => new OldSqlite(rtDb) })
    const oldMd = new OldService({ scanner: oldScanner, sqlite: () => { throw new Error('unused') }, markdown: () => new OldMarkdown({ root: rtVault, stateDir: rtState, scanner: oldScanner }) })
    await oldSql.save(oldProject, { key: 'wt06-sql', title: 'Real 0.6 wt sqlite cormorant', kind: 'fact', summary: 'Cormorant written by real 0.6 in linked worktree.', evidence: '0.6.', files: [] }, 's06')
    await oldMd.save(oldProject, { key: 'wt06-md', title: 'Real 0.6 wt markdown puffin', kind: 'fact', summary: 'Puffin written by real 0.6 in linked worktree.', evidence: '0.6.', files: [] }, 's06')
    await oldSql.close(); await oldMd.close(); oldScanner.close()

    const rtSqlState = join(w.dir, 'real-wt-rt-sql-state')
    const newSql = memoryService(t, { ...w, database: rtDb, state: rtSqlState }, 'sqlite')
    const newMd = memoryService(t, { ...w, vault: rtVault, state: rtState }, 'markdown')
    assert.equal((await newSql.search(cleanScope, 'cormorant')).status, 'ok')
    assert.equal((await newMd.search(cleanScope, 'puffin')).status, 'ok')
    await newSql.close(); await newMd.close()
  }
})

for (const backend of ['sqlite', 'markdown']) {
  test(`migrated legacy worktree record never resurrects after update, delete and restart while rollback copy stays intact (${backend})`, async t => {
    const w = await workspace(t)
    const git = (args, cwd) => promisify(execFile)('git', args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    })
    const mainRepo = join(w.dir, `resurrect-main-${backend}`)
    const wtDir = join(w.dir, `resurrect-wt-${backend}`)
    await mkdir(mainRepo, { recursive: true })
    await git(['init', '-b', 'main'], mainRepo)
    await writeFile(join(mainRepo, 'a.txt'), 'v1\n')
    await git(['add', 'a.txt'], mainRepo)
    await git(['commit', '-m', 'init'], mainRepo)
    await git(['worktree', 'add', '-b', 'feat', wtDir], mainRepo)

    const { projectScope } = await import('../lib/core/scope.js')
    const wtScope = await projectScope(wtDir)
    const mainScope = await projectScope(mainRepo)
    const oldPhrase = 'ANCIENT_ZEPPELIN_TOKEN'
    const newPhrase = 'MODERN_GLIDER_POLICY'
    const v2Phrase = 'REFINED_AIRSHIP_RULE'

    // Seed legacy 0.6.x record under wtDir.
    let legacyNotePath = null, legacyNoteHash = null
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w.database)
      db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
        summary TEXT NOT NULL, evidence TEXT NOT NULL, files TEXT NOT NULL, source_session TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project, key));
        CREATE VIRTUAL TABLE memory_fts USING fts5(title, body); PRAGMA user_version=1;`)
      const { lastInsertRowid } = db.prepare('INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(wtDir, 'deploy-rule', 2, 'Legacy zeppelin rule', 'fact', `Always verify ${oldPhrase} before deploy.`, '0.6 evidence.', '[]', 's06', Date.now())
      db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)')
        .run(lastInsertRowid, terms('deploy-rule Legacy zeppelin rule').join(' '), terms(`Always verify ${oldPhrase} before deploy. 0.6 evidence.`).join(' '))
      db.close()
    } else {
      const dir = join(w.vault, 'projects', scopeOf(wtDir), 'facts')
      await mkdir(dir, { recursive: true })
      legacyNotePath = join(dir, 'deploy-rule.md')
      await writeFile(legacyNotePath, encodeNote({
        title: 'Legacy zeppelin rule', type: 'note', tags: ['dsh', 'verified'],
        dsh_project: wtDir, dsh_key: 'deploy-rule', dsh_kind: 'fact',
        dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 's06',
      }, `# Legacy zeppelin rule\n\n## Conclusion\nAlways verify ${oldPhrase} before deploy.\n\n## Evidence\n0.6 evidence.\n\n## Search terms\nzeppelin deploy`))
      legacyNoteHash = await sha(legacyNotePath)
    }

    // 1. First session: finds legacy record, migrates it on update (replacing oldPhrase with newPhrase).
    const s1 = memoryService(t, w, backend)
    const foundLegacy = await s1.search(wtScope, oldPhrase)
    assert.equal(foundLegacy.status, 'ok')
    assert.equal(foundLegacy.records[0].key, 'deploy-rule')
    const migrated = await s1.save(wtScope, {
      key: 'deploy-rule', title: 'Modern glider policy', kind: 'fact',
      summary: `Follow ${newPhrase} for every release.`, evidence: 'Migrated in 0.7.', files: [],
      expected_revision: foundLegacy.records[0].revision,
      expected_revision_token: foundLegacy.records[0].revision_token,
    }, 'v07-s1')
    assert.equal((await s1.search(wtScope, newPhrase)).status, 'ok')
    // Searching the OLD phrase must NOT resurrect the legacy copy!
    assert.equal((await s1.search(wtScope, oldPhrase)).status, 'no-match', 'old phrase must not resurrect legacy copy after migration')
    assert.deepEqual((await s1.search(wtScope, oldPhrase, { includeStale: true })).records, [])

    // 2. Second update in primary scope, then delete primary record.
    const updated = await s1.save(wtScope, {
      key: 'deploy-rule', title: 'Refined airship rule', kind: 'fact',
      summary: `Apply ${v2Phrase} consistently.`, evidence: 'Second update.', files: [],
      expected_revision: migrated.revision,
      expected_revision_token: migrated.revision_token,
    }, 'v07-s1')
    assert.equal((await s1.search(wtScope, v2Phrase)).status, 'ok')
    assert.equal((await s1.search(wtScope, oldPhrase)).status, 'no-match')
    await s1.forget(mainScope, 'deploy-rule', updated.revision, updated.revision_token)
    await s1.close()

    // 3. Simulated process restart: brand-new MemoryService instance MUST NOT resurrect the deleted legacy record!
    const s2 = memoryService(t, w, backend)
    assert.equal((await s2.search(wtScope, oldPhrase)).status, 'no-match', 'legacy copy must stay hidden after primary deletion and restart')
    assert.equal((await s2.search(wtScope, v2Phrase)).status, 'no-match')
    assert.deepEqual((await s2.search(wtScope, '', { includeStale: true })).records, [])
    // Read-only restart also respects the persisted tombstone without writing.
    const roRestart = memoryService(t, w, backend, { readOnly: true })
    assert.equal((await roRestart.search(wtScope, oldPhrase)).status, 'no-match')
    await roRestart.close()

    // 4. Re-creating the same key later in primary works cleanly while oldPhrase stays hidden.
    await s2.save(wtScope, {
      key: 'deploy-rule', title: 'Fresh post-delete rule', kind: 'fact',
      summary: 'BRAND_NEW_KITE_RULE created after deletion.', evidence: 'Re-created.', files: [],
    }, 'v07-s2')
    assert.equal((await s2.search(wtScope, 'BRAND_NEW_KITE_RULE')).status, 'ok')
    assert.equal((await s2.search(wtScope, oldPhrase)).status, 'no-match')
    await s2.close()

    // 5. Rollback copy on disk stayed physically intact for 0.6.0-beta.2 downgrade!
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w.database, { readOnly: true })
      cleanup(t, () => db.close())
      const legacyRow = db.prepare('SELECT summary FROM memories WHERE project=? AND key=?').get(wtDir, 'deploy-rule')
      assert.match(legacyRow?.summary ?? '', new RegExp(oldPhrase), 'SQLite rollback copy stays intact for 0.6 downgrade')
    } else {
      assert.equal(await sha(legacyNotePath), legacyNoteHash, 'Markdown rollback copy stays byte-identical for 0.6 downgrade')
    }
  })

  test(`dual worktree delete SIGKILL recovery and corrupt tombstone fail-closed never resurrect legacy copies (${backend})`, { timeout: 25000 }, async t => {
    const w = await workspace(t)
    const git = (args, cwd) => promisify(execFile)('git', args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    })
    const mainRepo = join(w.dir, `dual-main-${backend}`)
    const wt1 = join(w.dir, `dual-wt1-${backend}`)
    const wt2 = join(w.dir, `dual-wt2-${backend}`)
    await mkdir(mainRepo, { recursive: true })
    await git(['init', '-b', 'main'], mainRepo)
    await writeFile(join(mainRepo, 'a.txt'), 'v1\n')
    await git(['add', 'a.txt'], mainRepo)
    await git(['commit', '-m', 'init'], mainRepo)
    await git(['worktree', 'add', '-b', 'feat-1', wt1], mainRepo)
    await git(['worktree', 'add', '-b', 'feat-2', wt2], mainRepo)

    const { projectScope } = await import('../lib/core/scope.js')
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(wt1)
    const wt2Scope = await projectScope(wt2)

    // Seed TWO linked worktrees with legacy 0.6.x copies of the same key.
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w.database)
      db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
        summary TEXT NOT NULL, evidence TEXT NOT NULL, files TEXT NOT NULL, source_session TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project, key));
        CREATE VIRTUAL TABLE memory_fts USING fts5(title, body); PRAGMA user_version=1;`)
      for (const [wtPath, phrase] of [[wt1, 'WT1_LEGACY_ALBATROSS'], [wt2, 'WT2_LEGACY_PELICAN']]) {
        const { lastInsertRowid } = db.prepare('INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(wtPath, 'shared-deploy', 1, `Legacy ${phrase}`, 'fact', `Old rule ${phrase}.`, '0.6.', '[]', 's06', Date.now())
        db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)')
          .run(lastInsertRowid, terms(`shared-deploy Legacy ${phrase}`).join(' '), terms(`Old rule ${phrase}. 0.6.`).join(' '))
      }
      db.close()
    } else {
      for (const [wtPath, phrase] of [[wt1, 'WT1_LEGACY_ALBATROSS'], [wt2, 'WT2_LEGACY_PELICAN']]) {
        const dir = join(w.vault, 'projects', scopeOf(wtPath), 'facts')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'shared-deploy.md'), encodeNote({
          title: `Legacy ${phrase}`, type: 'note', tags: ['dsh', 'verified'],
          dsh_project: wtPath, dsh_key: 'shared-deploy', dsh_kind: 'fact',
          dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 's06',
        }, `# Legacy ${phrase}\n\n## Conclusion\nOld rule ${phrase}.\n\n## Evidence\n0.6.\n\n## Search terms\n${phrase}`))
      }
    }

    // 1. Two unmasked legacy worktrees with the same key trigger KEY_CONFLICT until explicit source selection.
    const s1 = memoryService(t, w, backend)
    const foundWt1 = await s1.search(wt1Scope, 'WT1_LEGACY_ALBATROSS')
    assert.equal(foundWt1.status, 'degraded')
    assert.equal(foundWt1.diagnostics.degraded, 'key-conflict')
    assert.equal(foundWt1.records[0].key, 'shared-deploy')
    await assert.rejects(s1.save(wt1Scope, {
      key: 'shared-deploy', title: 'Main migrated condor', kind: 'fact',
      summary: 'Active rule MAIN_MIGRATED_CONDOR.', evidence: 'Migrated.', files: [],
      expected_revision: foundWt1.records[0].revision,
      expected_revision_token: foundWt1.records[0].revision_token,
    }, 's1'), error => error.code === 'KEY_CONFLICT')
    const migrated = await s1.save(wt1Scope, {
      key: 'shared-deploy', title: 'Main migrated condor', kind: 'fact',
      summary: 'Active rule MAIN_MIGRATED_CONDOR.', evidence: 'Migrated.', files: [],
      expected_revision: foundWt1.records[0].revision,
      expected_revision_token: foundWt1.records[0].revision_token,
      conflict_resolution: 'select_source',
    }, 's1')
    const tombstoneFile = s1.tombstonePath(mainRepo)
    await s1.close()

    // 2. Real plugin delete path SIGKILL between write-ahead ledger PREPARED and primary deletion!
    const lib = new URL('../lib/', import.meta.url).href
    const killDelete = async (phase) => {
      const childScript = `
        const { MemoryService } = await import(${JSON.stringify(lib + 'core/service.js')})
        const { SecretScanner } = await import(${JSON.stringify(lib + 'core/secrets.js')})
        const { SqliteStore } = await import(${JSON.stringify(lib + 'stores/sqlite-store.js')})
        const { MarkdownStore } = await import(${JSON.stringify(lib + 'stores/markdown-store.js')})
        const [backend, phase, db, vault, state, project, wtPath, rev, token] = process.argv.slice(1)
        const scanner = new SecretScanner()
        const onDeletePhase = async (hit) => {
          if (hit !== phase) return
          process.stdout.write('READY:' + hit + '\\n')
          await new Promise(() => {})
        }
        const svc = new MemoryService({
          scanner, stateDir: state, onDeletePhase,
          sqlite: () => new SqliteStore(db),
          markdown: backend === 'markdown' ? () => new MarkdownStore({ root: vault, stateDir: state, scanner }) : null,
        })
        await svc.forget({ host: 'local', remote: false, project, checkoutDir: wtPath, cwd: wtPath }, 'shared-deploy', Number(rev), token)
        await svc.close()
      `
      const child = spawn(process.execPath, ['--input-type=module', '--eval', childScript, backend, phase, w.database, w.vault, w.state, mainRepo, wt1, String(migrated.revision), migrated.revision_token], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', c => { stderr += c })
      await new Promise((resolve, reject) => {
        let buf = ''
        child.stdout.on('data', c => { buf += c; if (buf.includes(`READY:${phase}`)) resolve() })
        child.on('exit', code => reject(new Error(`child exited before READY:${phase} (${code}, ${stderr})`)))
        child.on('error', reject)
      })
      child.kill('SIGKILL')
      const [code, signal] = await once(child, 'exit')
      assert.equal(code, null); assert.equal(signal, 'SIGKILL')
    }

    await killDelete('after-tombstone-before-forget')

    // 3. After mid-delete SIGKILL (ledger PREPARED written, primary not yet deleted):
    //    NEITHER wt1 NOR wt2 resurrects old copies, pending key is withheld with degraded status (never healthy no-match),
    //    and retrying forget() with the original token completes recovery cleanly!
    const s2 = memoryService(t, w, backend)
    const wt1During = await s2.search(wt1Scope, 'WT1_LEGACY_ALBATROSS')
    assert.deepEqual(wt1During.records, [])
    assert.equal(wt1During.status, 'degraded')
    assert.equal(wt1During.diagnostics.degraded, 'delete-pending')
    const wt2During = await s2.search(wt2Scope, 'WT2_LEGACY_PELICAN')
    assert.deepEqual(wt2During.records, [], 'other worktree legacy copy must stay suppressed during interrupted delete')
    assert.equal(wt2During.status, 'degraded')
    const primaryDuring = await s2.search(wt2Scope, 'MAIN_MIGRATED_CONDOR')
    assert.deepEqual(primaryDuring.records, [], 'pending-delete key must not be recalled before reconciliation')
    assert.equal(primaryDuring.status, 'degraded')
    // Retry forget() recovers cleanly and deletes the primary record.
    const removed = await s2.forget(wt1Scope, 'shared-deploy', migrated.revision, migrated.revision_token)
    assert.equal(removed.forgotten, 'shared-deploy')
    assert.equal(removed.outcome, 'COMMITTED')
    await s2.close()

    // 4. Fresh restart after recovered delete: main, wt1 and wt2 ALL stay empty (zero resurrection).
    const s3 = memoryService(t, w, backend)
    assert.equal((await s3.search(mainScope, 'MAIN_MIGRATED_CONDOR')).status, 'no-match')
    assert.equal((await s3.search(wt1Scope, 'WT1_LEGACY_ALBATROSS')).status, 'no-match')
    assert.equal((await s3.search(wt2Scope, 'WT2_LEGACY_PELICAN')).status, 'no-match', 'second worktree legacy copy never resurrects after delete + restart')
    assert.deepEqual((await s3.search(wt2Scope, '', { includeStale: true })).records, [])
    await s3.close()

    // 5. Corrupt v1 tombstone file fails closed: NEVER falls back to exposing legacy copies, reports degraded, and refuses writes.
    await mkdir(dirname(tombstoneFile), { recursive: true })
    await writeFile(tombstoneFile, '{CORRUPT_TOMBSTONE_JSON')
    const s4 = memoryService(t, w, backend)
    const corruptWt1 = await s4.search(wt1Scope, 'WT1_LEGACY_ALBATROSS')
    const corruptWt2 = await s4.search(wt2Scope, 'WT2_LEGACY_PELICAN')
    assert.equal(corruptWt1.status, 'degraded')
    assert.equal(corruptWt1.diagnostics.degraded, 'legacy-worktree-state-unreadable')
    assert.deepEqual(corruptWt1.records, [], 'corrupt tombstone must fail closed instead of exposing wt1 legacy copy')
    assert.equal(corruptWt2.status, 'degraded')
    assert.deepEqual(corruptWt2.records, [], 'corrupt tombstone must fail closed instead of exposing wt2 legacy copy')
    await assert.rejects(
      s4.save(mainScope, { key: 'another-key', title: 'Blocked', kind: 'fact', summary: 'Blocked by corrupt v1 tombstone.', evidence: 'Check.', files: [] }, 's4'),
      error => error.code === 'LEGACY_STATE_UNREADABLE',
    )
    await s4.close()
  })
}
