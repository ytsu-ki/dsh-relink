// P1-B regression suite: Markdown logical key and physical path unity, renamed-file in-place
// update/forget, pre-existing duplicate KEY_CONFLICT blocking and controlled disambiguation,
// keyless legacy notes, private/occupied guards, interleaved rename races and OS-process races.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspace, memoryService, fact } from './helpers.js'
import { MemoryService } from '../lib/core/service.js'
import { SqliteStore } from '../lib/stores/sqlite-store.js'
import { MarkdownStore } from '../lib/stores/markdown-store.js'
import { SecretScanner } from '../lib/core/secrets.js'
import { projectScope } from '../lib/core/scope.js'
import { encodeNote, scopeOf } from '../lib/stores/note.js'
import { terms } from '../lib/core/text.js'

const execFileAsync = promisify(execFile)
const libUrl = new URL('../lib/', import.meta.url).href
const sha = async p => createHash('sha256').update(await readFile(p)).digest('hex')

async function seedNoteFile(vault, project, filename, metaOverrides, summary) {
  const dir = join(vault, 'projects', scopeOf(project), 'facts')
  await mkdir(dir, { recursive: true })
  const title = metaOverrides.title || 'Seeded note'
  const raw = encodeNote({
    title,
    type: 'note',
    tags: ['dsh', 'verified'],
    dsh_project: project,
    dsh_kind: 'fact',
    dsh_status: 'verified',
    dsh_updated_at: Date.now(),
    dsh_files: [],
    dsh_source_session: 'seed',
    ...metaOverrides,
  }, `# ${title}\n\n## Conclusion\n${summary}\n\n## Evidence\nSeeded evidence.\n\n## Search terms\n${terms(`${title} ${summary}`).join(' ')}`)
  const full = join(dir, filename)
  await writeFile(full, raw, 'utf8')
  return full
}

test('P1-B: renamed Markdown note invalidates old token, blocks blind duplicate creation, and updates/forgets the actual physical file', async t => {
  const w = await workspace(t)
  const scope = await projectScope(w.project)
  const svc = memoryService(t, w, 'markdown')
  const saved = await svc.save(scope, { ...fact, key: 'rename-key', summary: 'INITIAL_RENAMED_PAYLOAD' }, 's1')
  const oldToken = saved.revision_token
  const oldRev = saved.revision
  const defaultPath = saved.path
  await svc.close()

  // Externally rename facts/rename-key.md -> facts/custom-name.md keeping dsh_key: rename-key.
  const renamedPath = join(dirname(defaultPath), 'custom-name.md')
  await rename(defaultPath, renamedPath)
  const hashBefore = await sha(renamedPath)

  const svc2 = memoryService(t, w, 'markdown')

  // 1. Pre-rename token MUST fail (physical path changed) and preserve bytes!
  await assert.rejects(
    svc2.save(scope, { ...fact, key: 'rename-key', summary: 'OLD_TOKEN_WRITE', expected_revision: oldRev, expected_revision_token: oldToken }, 's2'),
    err => err.code === 'REVISION_CONFLICT',
  )
  assert.equal(await sha(renamedPath), hashBefore)
  assert.equal(await stat(defaultPath).then(() => true, () => false), false)

  // 2. Blind create (expected_revision omitted and 0) MUST reject and NEVER create facts/rename-key.md!
  await assert.rejects(
    svc2.save(scope, { ...fact, key: 'rename-key', summary: 'BLIND_DUP_OMITTED' }, 's2'),
    err => err.code === 'REVISION_CONFLICT',
  )
  await assert.rejects(
    svc2.save(scope, { ...fact, key: 'rename-key', summary: 'BLIND_DUP_ZERO', expected_revision: 0 }, 's2'),
    err => err.code === 'REVISION_CONFLICT',
  )
  assert.equal(await stat(defaultPath).then(() => true, () => false), false)
  assert.equal(await sha(renamedPath), hashBefore)

  // 3. Re-search finds the renamed file and issues a fresh path-bound token.
  const found = await svc2.search(scope, 'INITIAL_RENAMED_PAYLOAD')
  assert.equal(found.status, 'ok')
  assert.equal(found.records.length, 1)
  assert.equal(found.records[0].key, 'rename-key')
  assert.equal(found.records[0].path, renamedPath)
  assert.notEqual(found.records[0].revision_token, oldToken)

  // 4. Update with fresh token updates facts/custom-name.md IN PLACE (never creating facts/rename-key.md!).
  const updated = await svc2.save(scope, {
    ...fact, key: 'rename-key', summary: 'UPDATED_RENAMED_IN_PLACE',
    expected_revision: found.records[0].revision,
    expected_revision_token: found.records[0].revision_token,
  }, 's2')
  assert.equal(updated.outcome, 'COMMITTED')
  assert.equal(updated.path, renamedPath)
  assert.equal(await stat(defaultPath).then(() => true, () => false), false)
  assert.match(await readFile(renamedPath, 'utf8'), /UPDATED_RENAMED_IN_PLACE/)
  assert.equal((await readdir(join(w.state, 'history'))).length, 1, 'prior bytes saved to history')

  // 5. Forget with current token removes facts/custom-name.md to recoverable trash -> 0 remaining records!
  const forgotten = await svc2.forget(scope, 'rename-key', updated.revision, updated.revision_token)
  assert.equal(forgotten.outcome, 'COMMITTED')
  assert.equal(forgotten.partial_removal, undefined)
  assert.equal(await stat(renamedPath).then(() => true, () => false), false)
  assert.equal(await stat(forgotten.recoverable_at).then(() => true, () => false), true)
  const afterForget = await svc2.search(scope, 'rename-key')
  assert.equal(afterForget.status, 'no-match')
  assert.equal(afterForget.records.length, 0)
  await svc2.close()
})

test('P1-B: duplicate logical keys (identical and distinct content) report KEY_CONFLICT, suppress auto-recall, and support safe disambiguation & honest partial forget', async t => {
  // Case A: Identical content in two files -> controlled disambiguation via save(select_source).
  const w1 = await workspace(t)
  const scope1 = await projectScope(w1.project)
  const fileA = await seedNoteFile(w1.vault, w1.project, 'alpha-copy.md', { dsh_key: 'dup-ident', title: 'Identical Note' }, 'IDENTICAL_DUP_PAYLOAD')
  const fileB = await seedNoteFile(w1.vault, w1.project, 'beta-copy.md', { dsh_key: 'dup-ident', title: 'Identical Note' }, 'IDENTICAL_DUP_PAYLOAD')
  const hashA = await sha(fileA)
  const hashB = await sha(fileB)

  const svc1 = memoryService(t, w1, 'markdown')
  const explicit = await svc1.search(scope1, 'dup-ident', { includeWriteTokens: true })
  assert.equal(explicit.status, 'degraded')
  assert.equal(explicit.diagnostics.degraded, 'key-conflict')
  assert.equal(explicit.records.length, 0, 'explicit search must not return duplicate active records')
  const conflict = explicit.diagnostics.key_conflicts.find(c => c.key === 'dup-ident')
  assert(conflict && conflict.same_slot_duplicate === true && conflict.candidates.length === 2)
  assert.notEqual(conflict.candidates[0].candidate_id, conflict.candidates[1].candidate_id)
  assert.notEqual(conflict.candidates[0].revision_token, conflict.candidates[1].revision_token)
  assert(!JSON.stringify(conflict).includes(w1.vault), 'conflict diagnostics must not leak raw vault paths')

  // Auto-recall must NOT pick one and must NOT return two valid memories (nor emit write tokens!).
  const autoRec = await svc1.search(scope1, 'IDENTICAL_DUP_PAYLOAD', { includeWriteTokens: false })
  assert.equal(autoRec.status, 'degraded')
  assert.equal(autoRec.records.length, 0)
  assert(!JSON.stringify(autoRec).includes('rt1.'))

  // Normal blind save, normal update, and normal forget ALL reject with KEY_CONFLICT without modifying files!
  await assert.rejects(svc1.save(scope1, { ...fact, key: 'dup-ident', expected_revision: 0 }, 's'), err => err.code === 'KEY_CONFLICT')
  await assert.rejects(svc1.save(scope1, {
    ...fact, key: 'dup-ident', expected_revision: conflict.candidates[0].revision, expected_revision_token: conflict.candidates[0].revision_token,
  }, 's'), err => err.code === 'KEY_CONFLICT')
  await assert.rejects(svc1.forget(scope1, 'dup-ident', conflict.candidates[0].revision, conflict.candidates[0].revision_token), err => err.code === 'KEY_CONFLICT')
  assert.equal(await sha(fileA), hashA)
  assert.equal(await sha(fileB), hashB)

  // Explicit select_source save selects candidate 0 (alpha-copy.md), archives beta-copy.md to trash!
  const resolved = await svc1.save(scope1, {
    ...fact, key: 'dup-ident', summary: 'DISAMBIGUATED_ALPHA_WINNER',
    expected_revision: conflict.candidates[0].revision,
    expected_revision_token: conflict.candidates[0].revision_token,
    conflict_resolution: 'select_source',
  }, 's')
  assert.equal(resolved.outcome, 'COMMITTED')
  assert.equal(resolved.path, fileA)
  assert.equal(resolved.disambiguated_to_trash.length, 1)
  assert.equal(await sha(resolved.disambiguated_to_trash[0]), hashB, 'non-selected duplicate preserved byte-for-byte in trash')
  assert.equal(await stat(fileB).then(() => true, () => false), false)
  const afterRes = await svc1.search(scope1, 'DISAMBIGUATED_ALPHA_WINNER')
  assert.equal(afterRes.status, 'ok')
  assert.equal(afterRes.records.length, 1)
  await svc1.close()

  // Case B: Distinct content in two files -> selective forget removes ONLY chosen file and reports partial_removal honestly!
  const w2 = await workspace(t)
  const scope2 = await projectScope(w2.project)
  const keepFile = await seedNoteFile(w2.vault, w2.project, 'keep-old.md', { dsh_key: 'dup-part', title: 'Old valid' }, 'OLD_KEEP_SURVIVES')
  const dropFile = await seedNoteFile(w2.vault, w2.project, 'dup-part.md', { dsh_key: 'dup-part', title: 'Accidental dup' }, 'ACCIDENTAL_DUP_DROP')
  const keepHash = await sha(keepFile)
  const dropHash = await sha(dropFile)

  const svc2 = memoryService(t, w2, 'markdown')
  const found2 = await svc2.search(scope2, 'dup-part', { includeWriteTokens: true })
  const conf2 = found2.diagnostics.key_conflicts.find(c => c.key === 'dup-part')
  assert.equal(conf2.candidates.length, 2)
  // Candidate sorted by relPath: facts/dup-part.md is index 0, facts/keep-old.md is index 1.
  const dropCand = conf2.candidates[0]
  const partialDel = await svc2.forget(scope2, {
    key: 'dup-part',
    expected_revision: dropCand.revision,
    expected_revision_token: dropCand.revision_token,
    conflict_resolution: 'select_source',
  })
  assert.equal(partialDel.outcome, 'COMMITTED')
  assert.equal(partialDel.partial_removal, true, 'must not falsely claim entire key was forgotten')
  assert.equal(partialDel.key_still_present, true)
  assert.equal(partialDel.remaining_copies, 1)
  assert.equal(await sha(partialDel.recoverable_at), dropHash)
  assert.equal(await sha(keepFile), keepHash)
  assert.equal(await stat(dropFile).then(() => true, () => false), false)

  // Surviving file is now uniquely queryable and healthy!
  const survivor = await svc2.search(scope2, 'OLD_KEEP_SURVIVES')
  assert.equal(survivor.status, 'ok')
  assert.equal(survivor.records.length, 1)
  assert.equal(survivor.records[0].path, keepFile)
  await svc2.close()
})

test('P1-B: private renamed note, default-slot name collision, keyless legacy note, and interleaved rename during publish', async t => {
  const w = await workspace(t)
  const scope = await projectScope(w.project)

  // 1. Private renamed note (dsh_private: true, dsh_key: secret-k) blocks blind create without leaking content!
  await seedNoteFile(w.vault, w.project, 'hidden-renamed.md', { dsh_key: 'secret-k', dsh_private: true, title: 'Private' }, 'TOP_SECRET_NEVER_LEAK')
  // 2. Default slot facts/other-k.md holds dsh_key: actual-k -> creating other-k must NOT clobber it!
  const swappedPath = await seedNoteFile(w.vault, w.project, 'other-k.md', { dsh_key: 'actual-k', title: 'Swapped' }, 'ACTUAL_K_IN_OTHER_FILENAME')
  const swappedHash = await sha(swappedPath)
  // 3. Valid legacy keyless note (no dsh_key in frontmatter -> fallback to basename 'legacy-nokey').
  const keylessPath = await seedNoteFile(w.vault, w.project, 'legacy-nokey.md', { title: 'Keyless Note' }, 'KEYLESS_LEGACY_BODY')

  const svc = memoryService(t, w, 'markdown')
  await assert.rejects(
    svc.save(scope, { ...fact, key: 'secret-k', summary: 'Overwrite private' }, 's'),
    err => err.code === 'SLOT_OCCUPIED' && !String(err.message).includes('TOP_SECRET_NEVER_LEAK'),
  )
  const privSearch = await svc.search(scope, 'secret-k')
  assert.equal(privSearch.records.length, 0)
  assert.equal(privSearch.status, 'degraded')
  assert.equal(privSearch.diagnostics.degraded, 'slot-occupied')
  assert(!JSON.stringify(privSearch).includes('TOP_SECRET_NEVER_LEAK'))

  // Creating other-k is blocked with SLOT_OCCUPIED (SLOT_NAME_COLLISION); actual-k remains untouched!
  await assert.rejects(
    svc.save(scope, { ...fact, key: 'other-k', summary: 'Must not clobber' }, 's'),
    err => err.code === 'SLOT_OCCUPIED',
  )
  assert.equal(await sha(swappedPath), swappedHash)

  // Keyless legacy note is found, blocks blind create, and updates in place!
  const foundKeyless = await svc.search(scope, 'KEYLESS_LEGACY_BODY')
  assert.equal(foundKeyless.status, 'ok')
  assert.equal(foundKeyless.records[0].key, 'legacy-nokey')
  await assert.rejects(
    svc.save(scope, { ...fact, key: 'legacy-nokey', summary: 'Blind dup' }, 's'),
    err => err.code === 'REVISION_CONFLICT',
  )
  const updKeyless = await svc.save(scope, {
    ...fact, key: 'legacy-nokey', summary: 'KEYLESS_UPDATED_OK',
    expected_revision: foundKeyless.records[0].revision,
    expected_revision_token: foundKeyless.records[0].revision_token,
  }, 's')
  assert.equal(updKeyless.outcome, 'COMMITTED')
  assert.equal(updKeyless.path, keylessPath)
  await svc.close()

  // 4. Interleaved rename between TX 1 prepare and TX 2 publish MUST reject and preserve bytes!
  const w2 = await workspace(t)
  const scope2 = await projectScope(w2.project)
  const seedSvc = memoryService(t, w2, 'markdown')
  const seeded = await seedSvc.save(scope2, { ...fact, key: 'interleave-k', summary: 'BEFORE_INTERLEAVE' }, 's1')
  const origPath = seeded.path
  const movedPath = join(dirname(origPath), 'moved-mid-flight.md')
  const origHash = await sha(origPath)
  await seedSvc.close()

  const scanner = new SecretScanner('')
  const raceSvc = new MemoryService({
    scanner,
    sqlite: () => new SqliteStore(w2.database),
    sqliteReadOnly: () => new SqliteStore(w2.database, { readOnly: true }),
    markdown: () => new MarkdownStore({ root: w2.vault, stateDir: w2.state, scanner }),
    stateDir: w2.state,
    onLedgerPhase: async phase => {
      if (phase === 'after-prepare-before-publish') {
        await rename(origPath, movedPath)
      }
    },
  })
  await assert.rejects(
    raceSvc.save(scope2, {
      ...fact, key: 'interleave-k', summary: 'SHOULD_ABORT',
      expected_revision: seeded.revision, expected_revision_token: seeded.revision_token,
    }, 's2'),
    err => err.code === 'REVISION_CONFLICT',
  )
  await raceSvc.close()
  assert.equal(await stat(origPath).then(() => true, () => false), false)
  assert.equal(await sha(movedPath), origHash, 'moved file preserved byte-for-byte on mid-flight rename')
})

test('P1-B: two OS processes racing update on a renamed Markdown note produce strictly 1 winner and zero duplicate files', async t => {
  const w = await workspace(t)
  const scope = await projectScope(w.project)
  const svc = memoryService(t, w, 'markdown')
  const seeded = await svc.save(scope, { ...fact, key: 'race-renamed', summary: 'INITIAL_RACE' }, 'init')
  const defaultPath = seeded.path
  const renamedPath = join(dirname(defaultPath), 'renamed-race-slot.md')
  await svc.close()
  await rename(defaultPath, renamedPath)

  const svc2 = memoryService(t, w, 'markdown')
  const found = (await svc2.search(scope, 'INITIAL_RACE')).records[0]
  await svc2.close()

  const workerScript = `
    const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
    const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
    const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
    const { MarkdownStore } = await import(${JSON.stringify(libUrl + 'stores/markdown-store.js')})
    const [db, vault, state, payloadJson] = process.argv.slice(1)
    const p = JSON.parse(payloadJson)
    const scanner = new SecretScanner('')
    const svc = new MemoryService({
      scanner, stateDir: state,
      sqlite: () => new SqliteStore(db),
      sqliteReadOnly: () => new SqliteStore(db, { readOnly: true }),
      markdown: () => new MarkdownStore({ root: vault, stateDir: state, scanner }),
    })
    try {
      const res = await svc.save(p.scope, p.args, p.session)
      console.log(JSON.stringify({ ok: true, path: res.path, outcome: res.outcome }))
    } catch (err) {
      console.log(JSON.stringify({ ok: false, code: err.code || err.name }))
    } finally {
      await svc.close(); scanner.close()
    }
  `
  const runWorker = async payload => {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', workerScript, w.database, w.vault, w.state, JSON.stringify(payload)])
    return JSON.parse(stdout.trim())
  }

  const results = await Promise.all([
    runWorker({ scope, session: 'p1', args: { ...fact, key: 'race-renamed', summary: 'WINNER_P1', expected_revision: found.revision, expected_revision_token: found.revision_token } }),
    runWorker({ scope, session: 'p2', args: { ...fact, key: 'race-renamed', summary: 'WINNER_P2', expected_revision: found.revision, expected_revision_token: found.revision_token } }),
  ])
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results))
  assert.equal(results.filter(r => !r.ok).length, 1, JSON.stringify(results))
  assert.equal(results.find(r => r.ok).path, renamedPath)
  assert.equal(await stat(defaultPath).then(() => true, () => false), false)
  const mdFiles = (await readdir(dirname(renamedPath))).filter(f => f.endsWith('.md'))
  assert.deepEqual(mdFiles, ['renamed-race-slot.md'])
  assert(fileURLToPath(import.meta.url).endsWith('.test.js'))
})

test('cross-backend unmasked same-key conflict surfaces KEY_CONFLICT even on secondary-only body phrase queries', async t => {
  const w = await workspace(t)
  const scope = await projectScope(w.project)

  // Seed same key in BOTH SQLite (distinct phrase) and Markdown (distinct phrase) without any ledger mask.
  const seedSql = new SqliteStore(w.database)
  await seedSql.save(scope.project, {
    key: 'cross-body-conflict',
    title: 'Cross body conflict SQL',
    kind: 'fact',
    summary: 'BETA_SQL_ONLY_PHRASE_UNIQUE',
    evidence: 'SQLite copy.',
    expected: 0,
  }, [], 's-sql')
  seedSql.close()

  const mdFacts = join(w.vault, 'projects', scopeOf(scope.project), 'facts')
  await mkdir(mdFacts, { recursive: true })
  await writeFile(join(mdFacts, 'cross-body-conflict.md'), encodeNote({
    title: 'Cross body conflict MD', type: 'note', tags: ['dsh', 'verified'],
    dsh_project: scope.project, dsh_key: 'cross-body-conflict', dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 's-md',
  }, '# Cross body conflict MD\n\n## Conclusion\nALPHA_MD_ONLY_PHRASE_UNIQUE\n\n## Evidence\nMD copy.\n'))

  const svc = memoryService(t, w, 'markdown')
  // Explicit search for a phrase ONLY present in the secondary SQLite copy must surface KEY_CONFLICT (not no-match)!
  const expSec = await svc.search(scope, 'BETA_SQL_ONLY_PHRASE_UNIQUE', { includeWriteTokens: true })
  assert.equal(expSec.status, 'degraded')
  assert.equal(expSec.diagnostics.degraded, 'key-conflict')
  const kc = expSec.diagnostics.key_conflicts?.find(c => c.key === 'cross-body-conflict')
  assert(kc && kc.candidates.length === 2, JSON.stringify(expSec.diagnostics))

  // Auto-recall for the secondary-only phrase must withhold BOTH copies and stay degraded!
  const autoSec = await svc.search(scope, 'BETA_SQL_ONLY_PHRASE_UNIQUE', { includeWriteTokens: false })
  assert.equal(autoSec.status, 'degraded')
  assert.equal(autoSec.records.length, 0)
  assert.equal(autoSec.diagnostics.degraded, 'key-conflict')

  // After resolving the conflict with select_source (picking Markdown), the old SQLite copy is masked and
  // searching BETA_SQL_ONLY_PHRASE_UNIQUE must return no-match (zero masked resurrection)!
  const mdCand = kc.candidates.find(c => c.backend === 'markdown')
  assert(mdCand?.revision_token)
  await svc.save(scope, {
    ...fact,
    key: 'cross-body-conflict',
    title: 'Resolved MD title',
    summary: 'GAMMA_RESOLVED_ONLY',
    expected_revision: mdCand.revision,
    expected_revision_token: mdCand.revision_token,
    conflict_resolution: 'select_source',
  }, 'resolve-s')
  const afterResolve = await svc.search(scope, 'BETA_SQL_ONLY_PHRASE_UNIQUE', { includeWriteTokens: true })
  assert.equal(afterResolve.status, 'no-match')
  assert.equal(afterResolve.records.length, 0)
  await svc.close()
})
