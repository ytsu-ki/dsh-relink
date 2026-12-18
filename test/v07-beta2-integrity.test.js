// Comprehensive integrity, generation, concurrency, crash-breakpoint and rollback-boundary
// test suite for dsh-relink 0.7.0-beta.2 (covers all core matrix items across SQLite and Markdown).
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as plugin from '../lib/memory-team.js'
import { MemoryService } from '../lib/core/service.js'
import { decodeRevisionToken } from '../lib/core/tokens.js'
import { SecretScanner } from '../lib/core/secrets.js'
import { projectScope } from '../lib/core/scope.js'
import { terms } from '../lib/core/text.js'
import { recallMessage } from '../lib/dsh/recall.js'
import { SqliteStore } from '../lib/stores/sqlite-store.js'
import { MarkdownStore } from '../lib/stores/markdown-store.js'
import { encodeNote, scopeOf } from '../lib/stores/note.js'
import { BACKENDS, workspace, memoryService, isolateHome, crashCanary, cleanup, callTool, fact } from './helpers.js'

const execFileAsync = promisify(execFile)
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const libUrl = new URL('../lib/', import.meta.url).href

async function git(args, cwd) {
  return execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

async function createGitRepoWithWorktrees(baseDir, name, wtNames = ['wt1', 'wt2']) {
  const mainRepo = join(baseDir, `${name}-main`)
  await mkdir(mainRepo, { recursive: true })
  await git(['init', '-b', 'main'], mainRepo)
  await writeFile(join(mainRepo, 'README.md'), 'init\n')
  await git(['add', 'README.md'], mainRepo)
  await git(['commit', '-m', 'init'], mainRepo)
  const worktrees = {}
  for (const wtName of wtNames) {
    const wtDir = join(baseDir, `${name}-${wtName}`)
    await git(['worktree', 'add', '-b', `branch-${wtName}`, wtDir], mainRepo)
    worktrees[wtName] = wtDir
  }
  return { mainRepo, worktrees }
}

function seedSqliteRow(dbPath, project, key, { revision = 1, title = `Title ${key}`, summary = `Summary ${key}`, evidence = 'Seed evidence.' } = {}) {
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
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(project, key, revision, title, 'fact', summary, evidence, '[]', 'legacy-06', Date.now())
    db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)')
      .run(lastInsertRowid, terms(`${key} ${title}`).join(' '), terms(`${summary} ${evidence}`).join(' '))
    return Number(lastInsertRowid)
  } finally {
    db.close()
  }
}

async function seedMarkdownNote(vault, project, key, { title = `Title ${key}`, summary = `Summary ${key}`, evidence = 'Seed evidence.', extraMeta = {} } = {}) {
  const dir = join(vault, 'projects', scopeOf(project), 'facts')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${key}.md`)
  const raw = encodeNote({
    title, type: 'note', tags: ['dsh', 'verified'],
    dsh_project: project, dsh_key: key, dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 'legacy-06',
    ...extraMeta,
  }, `# ${title}\n\n## Conclusion\n${summary}\n\n## Evidence\n${evidence}\n\n## Search terms\n${terms(`${title} ${summary}`).join(' ')}`)
  await writeFile(path, raw)
  return path
}

async function spawnAndKillAtPhase(scriptBody, args, readyMarker) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', scriptBody, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  await new Promise((resolvePromise, reject) => {
    let stdout = ''
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (stdout.includes(readyMarker)) resolvePromise()
    })
    child.on('exit', code => reject(new Error(`child exited before ${readyMarker} (code=${code}, stderr=${stderr})`)))
    child.on('error', reject)
  })
  child.kill('SIGKILL')
  const [code, signal] = await once(child, 'exit')
  assert.equal(code, null)
  assert.equal(signal, 'SIGKILL')
}

// ---------------------------------------------------------------------------
// 1. First create, argument validation, duplicate refusal, occupied slots, recall dedupe
// ---------------------------------------------------------------------------
for (const backend of BACKENDS) {
  test(`matrix 1 (${backend}): strict create/update/forget validation, legacy blocking from main, occupied slots and recall dedupe`, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, `m1-${backend}`, ['wt1'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(worktrees.wt1)
    const svc = memoryService(t, w, backend)

    // 1a. True first creates: omitted expected_revision and explicit 0.
    const c1 = await svc.save(mainScope, { ...fact, key: 'first-omitted' }, 's1')
    assert.equal(c1.outcome, 'COMMITTED')
    assert(typeof c1.revision_token === 'string' && c1.revision_token.startsWith('rt1.'))
    assert(typeof c1.operation_id === 'string')

    const c2 = await svc.save(mainScope, { ...fact, key: 'first-zero', expected_revision: 0 }, 's1')
    assert.equal(c2.outcome, 'COMMITTED')

    // 1b. Explicit null, negative, non-safe integer, string are all argument errors.
    for (const bad of [null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', '1', NaN, Infinity]) {
      await assert.rejects(
        svc.save(mainScope, { ...fact, key: 'bad-arg', expected_revision: bad }, 's1'),
        error => error.code === 'INVALID_ARGUMENT',
        `expected_revision=${String(bad)} must fail INVALID_ARGUMENT`,
      )
      await assert.rejects(
        svc.forget(mainScope, 'first-omitted', bad, c1.revision_token),
        error => error.code === 'INVALID_ARGUMENT',
      )
    }
    await assert.rejects(svc.forget(mainScope, 'first-omitted', 0, c1.revision_token), error => error.code === 'INVALID_ARGUMENT')
    await assert.rejects(svc.forget(mainScope, 'first-omitted', undefined, c1.revision_token), error => error.code === 'INVALID_ARGUMENT')

    // 1c. Duplicate create (omitted / 0) rejected; positive revision or old token on nonexistent key cannot create.
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'first-omitted' }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'first-omitted', expected_revision: 0 }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'missing-key', expected_revision: 1 }, 's1'), error => error.code === 'REVISION_TOKEN_REQUIRED')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'missing-key', expected_revision: 1, expected_revision_token: c1.revision_token }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'missing-key', expected_revision: 0, expected_revision_token: c1.revision_token }, 's1'), error => error.code === 'INVALID_ARGUMENT')
    assert.equal((await svc.search(mainScope, 'missing-key')).status, 'no-match')

    // 1d. Legacy record only on wt1 blocks blind create (omitted / 0) from BOTH wt1 AND main checkout!
    if (backend === 'sqlite') seedSqliteRow(w.database, worktrees.wt1, 'branch-only-legacy', { summary: 'WT1_BRANCH_LEGACY_DATA' })
    else await seedMarkdownNote(w.vault, worktrees.wt1, 'branch-only-legacy', { summary: 'WT1_BRANCH_LEGACY_DATA' })
    await assert.rejects(svc.save(wt1Scope, { ...fact, key: 'branch-only-legacy' }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(wt1Scope, { ...fact, key: 'branch-only-legacy', expected_revision: 0 }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'branch-only-legacy' }, 's1'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(svc.save(mainScope, { ...fact, key: 'branch-only-legacy', expected_revision: 0 }, 's1'), error => error.code === 'REVISION_CONFLICT')
    // Legacy content remains untouched.
    const foundWt1 = await svc.search(wt1Scope, 'WT1_BRANCH_LEGACY_DATA')
    assert.equal(foundWt1.status, 'ok')
    assert.equal(foundWt1.records[0].key, 'branch-only-legacy')

    // 1e. Markdown occupied slots: private, malformed, unreadable block blind create without leaking private text/paths.
    if (backend === 'markdown') {
      const privPath = await seedMarkdownNote(w.vault, mainRepo, 'private-slot', { summary: 'TOP_SECRET_PRIVATE_BODY', extraMeta: { dsh_private: true } })
      const privHash = await sha(privPath)
      await assert.rejects(
        svc.save(mainScope, { ...fact, key: 'private-slot' }, 's1'),
        error => error.code === 'SLOT_OCCUPIED' && !error.message.includes('TOP_SECRET_PRIVATE_BODY') && !error.message.includes(privPath),
      )
      assert.equal(await sha(privPath), privHash, 'private note bytes untouched')

      const badPath = join(w.vault, 'projects', scopeOf(mainRepo), 'facts', 'corrupt-slot.md')
      await writeFile(badPath, '---\n: [broken\n---\nCORRUPT_BODY')
      await assert.rejects(svc.save(mainScope, { ...fact, key: 'corrupt-slot' }, 's1'), error => error.code === 'SLOT_OCCUPIED')

      const unreadPath = join(w.vault, 'projects', scopeOf(mainRepo), 'facts', 'unreadable-slot.md')
      await writeFile(unreadPath, 'UNREADABLE_SECRET')
      await chmod(unreadPath, 0o000)
      t.after(() => chmod(unreadPath, 0o600).catch(() => {}))
      await assert.rejects(
        svc.save(mainScope, { ...fact, key: 'unreadable-slot' }, 's1'),
        error => error.code === 'SLOT_OCCUPIED' && !error.message.includes(unreadPath),
      )
    }

    // 1f. Auto-recall emits NO revision_token; recall dedupe detects delete+recreate even when numeric revision is 1 again!
    const auto1 = await svc.search(mainScope, 'first-omitted', { includeWriteTokens: false })
    assert.equal(auto1.records.length, 1)
    assert.equal(auto1.records[0].revision_token, undefined, 'auto-recall must not emit revision_token')
    assert(typeof auto1.records[0].version_id === 'string' && auto1.records[0].version_id.startsWith('v1:'))
    const msg1 = recallMessage({ project: mainRepo, result: auto1, last: null, budget: 6000 })
    assert.match(msg1.text, /Verified findings:/)

    await svc.forget(mainScope, 'first-omitted', c1.revision, c1.revision_token)
    const recreated = await svc.save(mainScope, { ...fact, key: 'first-omitted', summary: 'Recreated generation 2 content.' }, 's2')
    const auto2 = await svc.search(mainScope, 'first-omitted', { includeWriteTokens: false })
    assert.equal(auto2.records[0].revision_token, undefined)
    assert.notEqual(auto2.records[0].version_id, auto1.records[0].version_id)
    const msg2 = recallMessage({ project: mainRepo, result: auto2, last: msg1.recall, budget: 6000 })
    assert(!msg2.text.includes('unchanged since the previous recall'), 'recreated record must not be treated as unchanged recall')
    assert.match(msg2.text, /Recreated generation 2 content/)
    assert.equal(recreated.outcome, 'COMMITTED')
  })
}

// ---------------------------------------------------------------------------
// 2. Generations, collisions, dual-backend conflict, pinned worktree routing, store identity mismatch
// ---------------------------------------------------------------------------
for (const backend of BACKENDS) {
  test(`matrix 2 (${backend}): dual worktree collision, generation isolation, replay safety and canonical routing`, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, `m2-${backend}`, ['wt1', 'wt2'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(worktrees.wt1)
    const wt2Scope = await projectScope(worktrees.wt2)

    if (backend === 'sqlite') {
      seedSqliteRow(w.database, worktrees.wt1, 'shared-key', { revision: 1, title: 'WT1 value', summary: 'WT1_UNIQUE_VAL_ALPHA' })
      seedSqliteRow(w.database, worktrees.wt2, 'shared-key', { revision: 1, title: 'WT2 value', summary: 'WT2_UNIQUE_VAL_BETA' })
    } else {
      await seedMarkdownNote(w.vault, worktrees.wt1, 'shared-key', { title: 'WT1 value', summary: 'WT1_UNIQUE_VAL_ALPHA' })
      await seedMarkdownNote(w.vault, worktrees.wt2, 'shared-key', { title: 'WT2 value', summary: 'WT2_UNIQUE_VAL_BETA' })
    }

    const svc = memoryService(t, w, backend)
    const r1 = await svc.search(wt1Scope, 'WT1_UNIQUE_VAL_ALPHA')
    const r2 = await svc.search(wt2Scope, 'WT2_UNIQUE_VAL_BETA')
    assert.equal(r1.status, 'degraded')
    assert.equal(r1.diagnostics.degraded, 'key-conflict')
    assert(!JSON.stringify(r1).includes('WT2_UNIQUE_VAL_BETA'), 'wt1 search must never leak wt2 body')
    assert(!JSON.stringify(r2).includes('WT1_UNIQUE_VAL_ALPHA'), 'wt2 search must never leak wt1 body')
    const t1 = r1.records[0].revision_token
    const t2 = r2.records[0].revision_token
    assert.notEqual(t1, t2)

    // Without explicit conflict_resolution, migrating fails with KEY_CONFLICT.
    await assert.rejects(
      svc.save(wt1Scope, { ...fact, key: 'shared-key', summary: 'Unresolved.', expected_revision: r1.records[0].revision, expected_revision_token: t1 }, 's'),
      error => error.code === 'KEY_CONFLICT',
    )
    // Using wt2 token with wt1 revision fails cleanly if revisions differ, or without select_source fails KEY_CONFLICT.
    await assert.rejects(
      svc.save(wt1Scope, { ...fact, key: 'shared-key', summary: 'Mixed.', expected_revision: r1.records[0].revision }, 's'),
      error => error.code === 'REVISION_TOKEN_REQUIRED',
    )

    // Explicitly migrate wt1 into canonical primary slot.
    const migrated = await svc.save(wt1Scope, {
      key: 'shared-key', title: 'Canonical migrated', kind: 'fact',
      summary: 'CANONICAL_GEN1_VALUE', evidence: 'Migrated from wt1.', files: [],
      expected_revision: r1.records[0].revision,
      expected_revision_token: t1,
      conflict_resolution: 'select_source',
    }, 's')
    assert.equal(migrated.outcome, 'COMMITTED')
    if (backend === 'sqlite') assert.equal(migrated.revision, 1)

    // Attack newly migrated record with old numeric only, mixed rev/token, wt1 token, wt2 token.
    for (const [rev, tok, expectedCode] of [
      [migrated.revision, undefined, 'REVISION_TOKEN_REQUIRED'],
      [migrated.revision, t1, 'REVISION_CONFLICT'],
      [migrated.revision, t2, 'REVISION_CONFLICT'],
      [r1.records[0].revision, t1, 'REVISION_CONFLICT'],
      [r2.records[0].revision, t2, 'REVISION_CONFLICT'],
    ]) {
      await assert.rejects(
        svc.save(mainScope, { ...fact, key: 'shared-key', summary: 'ATTACK', expected_revision: rev, ...(tok ? { expected_revision_token: tok } : {}) }, 'atk'),
        error => error.code === expectedCode,
      )
      await assert.rejects(
        svc.forget(mainScope, 'shared-key', rev, tok),
        error => error.code === expectedCode,
      )
    }
    assert.match((await svc.search(mainScope, 'shared-key')).records[0].summary, /CANONICAL_GEN1_VALUE/)

    // Delete gen1 with explicit opId, recreate gen2 (revision 1 again in SQLite!), verify gen1 token & gen1 delete opId cannot harm gen2!
    const delOpId = 'del_gen1_fixed_id_01'
    const del1 = await svc.forget(mainScope, {
      key: 'shared-key',
      expected_revision: migrated.revision,
      expected_revision_token: migrated.revision_token,
      operation_id: delOpId,
    })
    assert.equal(del1.outcome, 'COMMITTED')

    const gen2 = await svc.save(mainScope, {
      key: 'shared-key', title: 'Gen2 record', kind: 'fact',
      summary: 'CANONICAL_GEN2_VALUE', evidence: 'Recreated.', files: [],
    }, 's2')
    assert.notEqual(gen2.revision_token, migrated.revision_token)

    // Old gen1 token cannot update or delete gen2!
    await assert.rejects(
      svc.save(mainScope, { ...fact, key: 'shared-key', summary: 'STALE_GEN1', expected_revision: migrated.revision, expected_revision_token: migrated.revision_token }, 'atk'),
      error => error.code === 'REVISION_CONFLICT',
    )
    await assert.rejects(
      svc.forget(mainScope, 'shared-key', migrated.revision, migrated.revision_token),
      error => error.code === 'REVISION_CONFLICT',
    )
    // Replaying gen1 delete operation_id returns gen1's original receipt WITHOUT touching gen2!
    const replayDel1 = await svc.forget(mainScope, {
      key: 'shared-key',
      expected_revision: migrated.revision,
      expected_revision_token: migrated.revision_token,
      operation_id: delOpId,
    })
    assert.equal(replayDel1.outcome, 'COMMITTED')
    assert.equal(replayDel1.idempotent_replay, true)
    assert.match((await svc.search(mainScope, 'shared-key')).records[0].summary, /CANONICAL_GEN2_VALUE/, 'replaying old delete opId must never delete later generation')
  })
}

test('matrix 2b: same-repo dual-backend conflict (even identical text), pinned worktree routing and unresolvable routing refusal', async t => {
  const w = await workspace(t)
  const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, 'm2-dual', ['wt1'])
  const mainScope = await projectScope(mainRepo)
  const wt1Scope = await projectScope(worktrees.wt1)

  // Seed IDENTICAL text in BOTH SQLite and Markdown canonical slots for mainRepo!
  seedSqliteRow(w.database, mainRepo, 'dual-same', { revision: 1, title: 'Identical', summary: 'EXACT_SAME_TEXT', evidence: 'Same.' })
  await seedMarkdownNote(w.vault, mainRepo, 'dual-same', { title: 'Identical', summary: 'EXACT_SAME_TEXT', evidence: 'Same.' })

  // Service configured with Markdown primary (knowledgeProject pinned to wt1!) + readOnly SQLite probe.
  const svc = memoryService(t, w, 'markdown', { markdownProject: worktrees.wt1 })
  assert.equal(svc.usesMarkdown(mainScope), true, 'pinned worktree resolves to canonical mainRepo')
  assert.equal(svc.usesMarkdown(wt1Scope), true)

  const found = await svc.search(mainScope, 'dual-same')
  assert.equal(found.status, 'degraded')
  assert.equal(found.diagnostics.degraded, 'key-conflict')
  assert.equal(found.diagnostics.key_conflicts[0].key, 'dual-same')

  // Blind save or unresolved update must reject with KEY_CONFLICT!
  await assert.rejects(svc.save(mainScope, { ...fact, key: 'dual-same' }, 's'), error => error.code === 'KEY_CONFLICT')
  await assert.rejects(
    svc.save(mainScope, { ...fact, key: 'dual-same', expected_revision: found.records[0].revision, expected_revision_token: found.records[0].revision_token }, 's'),
    error => error.code === 'KEY_CONFLICT',
  )
  // Explicit source selection resolves the dual-backend conflict cleanly.
  const resolved = await svc.save(mainScope, {
    ...fact, key: 'dual-same', summary: 'RESOLVED_TO_MARKDOWN',
    expected_revision: found.records[0].revision,
    expected_revision_token: found.records[0].revision_token,
    conflict_resolution: 'select_source',
  }, 's')
  assert.equal(resolved.outcome, 'COMMITTED')
  const after = await svc.search(mainScope, 'RESOLVED_TO_MARKDOWN')
  assert.equal(after.status, 'ok')
  await svc.close()

  // Store-group identity mismatch: reusing the SAME stateDir with SQLite primary must fail closed!
  const mismatched = memoryService(t, w, 'sqlite')
  const misSearch = await mismatched.search(mainScope, 'dual-same')
  assert.equal(misSearch.status, 'unavailable')
  assert.equal(misSearch.diagnostics.code, 'STATE_IDENTITY_MISMATCH')
  await assert.rejects(mismatched.save(mainScope, { ...fact, key: 'new-in-mismatch' }, 's'), error => error.code === 'STATE_IDENTITY_MISMATCH')
  await mismatched.close()

  // Unresolvable knowledgeProject refuses writes (never silently falls back to SQLite!).
  const badRouting = memoryService(t, w, 'markdown', { markdownProject: join(w.dir, 'nonexistent-wt') })
  await assert.rejects(badRouting.save(mainScope, { ...fact, key: 'no-fallback' }, 's'), error => error.code === 'ROUTING_UNRESOLVED')
  assert.equal((await badRouting.search(mainScope, 'anything')).diagnostics.code, 'ROUTING_UNRESOLVED')
})

// ---------------------------------------------------------------------------
// 3. Cross-process races: create/create, update/update, update/delete, dual-legacy migrate + external MD edit
// ---------------------------------------------------------------------------
for (const backend of BACKENDS) {
  test(`matrix 3 (${backend}): two independent processes racing create, update/update, update/delete and dual-legacy migrate`, { timeout: 30000 }, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, `m3-${backend}`, ['wt1', 'wt2'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(worktrees.wt1)
    const wt2Scope = await projectScope(worktrees.wt2)

    const workerScript = `
      const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
      const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
      const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
      const { MarkdownStore } = await import(${JSON.stringify(libUrl + 'stores/markdown-store.js')})
      const [backend, db, vault, state, action, payloadJson] = process.argv.slice(1)
      const p = JSON.parse(payloadJson)
      const scanner = new SecretScanner()
      const svc = new MemoryService({
        scanner, stateDir: state,
        sqlite: () => new SqliteStore(db),
        sqliteReadOnly: () => new SqliteStore(db, { readOnly: true }),
        markdown: backend === 'markdown' ? () => new MarkdownStore({ root: vault, stateDir: state, scanner }) : null,
      })
      try {
        if (action === 'save') {
          const res = await svc.save(p.scope, p.args, p.session)
          console.log(JSON.stringify({ ok: true, outcome: res.outcome, key: res.key, revision: res.revision }))
        } else {
          const res = await svc.forget(p.scope, p.args)
          console.log(JSON.stringify({ ok: true, outcome: res.outcome, forgotten: res.forgotten }))
        }
      } catch (err) {
        console.log(JSON.stringify({ ok: false, code: err.code || err.name, message: err.message }))
      } finally {
        await svc.close(); scanner.close()
      }
    `
    const runWorker = async (action, payload) => {
      const { stdout } = await execFileAsync(process.execPath, [
        '--input-type=module', '--eval', workerScript,
        backend, w.database, w.vault, w.state, action, JSON.stringify(payload),
      ])
      return JSON.parse(stdout.trim())
    }

    // 3a. Concurrent create/create on same key: exactly 1 wins.
    const creates = await Promise.all([
      runWorker('save', { scope: mainScope, session: 'p1', args: { ...fact, key: 'race-create', summary: 'Winner P1' } }),
      runWorker('save', { scope: mainScope, session: 'p2', args: { ...fact, key: 'race-create', summary: 'Winner P2' } }),
    ])
    assert.equal(creates.filter(r => r.ok).length, 1, JSON.stringify(creates))
    assert.equal(creates.filter(r => !r.ok).length, 1, JSON.stringify(creates))

    // 3b. Concurrent update/delete on same generation: exactly 1 wins.
    const svc = memoryService(t, w, backend)
    const seeded = await svc.save(mainScope, { ...fact, key: 'race-upd-del', summary: 'Initial.' }, 'init')
    const updDel = await Promise.all([
      runWorker('save', { scope: mainScope, session: 'u', args: { ...fact, key: 'race-upd-del', summary: 'Updated.', expected_revision: seeded.revision, expected_revision_token: seeded.revision_token } }),
      runWorker('forget', { scope: mainScope, args: { key: 'race-upd-del', expected_revision: seeded.revision, expected_revision_token: seeded.revision_token } }),
    ])
    assert.equal(updDel.filter(r => r.ok).length, 1, JSON.stringify(updDel))
    assert.equal(updDel.filter(r => !r.ok).length, 1, JSON.stringify(updDel))

    // 3c. Concurrent migration from TWO legacy worktrees: at most 1 wins, reopen sees <= 1 active record!
    if (backend === 'sqlite') {
      seedSqliteRow(w.database, worktrees.wt1, 'race-mig', { revision: 1, summary: 'LEGACY_WT1_RACE' })
      seedSqliteRow(w.database, worktrees.wt2, 'race-mig', { revision: 1, summary: 'LEGACY_WT2_RACE' })
    } else {
      await seedMarkdownNote(w.vault, worktrees.wt1, 'race-mig', { summary: 'LEGACY_WT1_RACE' })
      await seedMarkdownNote(w.vault, worktrees.wt2, 'race-mig', { summary: 'LEGACY_WT2_RACE' })
    }
    const rWt1 = (await svc.search(wt1Scope, 'LEGACY_WT1_RACE')).records[0]
    const rWt2 = (await svc.search(wt2Scope, 'LEGACY_WT2_RACE')).records[0]
    const migs = await Promise.all([
      runWorker('save', { scope: wt1Scope, session: 'm1', args: { ...fact, key: 'race-mig', summary: 'MIGRATED_BY_WT1', expected_revision: rWt1.revision, expected_revision_token: rWt1.revision_token, conflict_resolution: 'select_source' } }),
      runWorker('save', { scope: wt2Scope, session: 'm2', args: { ...fact, key: 'race-mig', summary: 'MIGRATED_BY_WT2', expected_revision: rWt2.revision, expected_revision_token: rWt2.revision_token, conflict_resolution: 'select_source' } }),
    ])
    assert.equal(migs.filter(r => r.ok).length, 1, JSON.stringify(migs))
    assert.equal(migs.filter(r => !r.ok).length, 1, JSON.stringify(migs))
    const reopen = memoryService(t, w, backend)
    const afterMig = await reopen.search(mainScope, 'race-mig')
    assert.equal(afterMig.status, 'ok')
    assert.equal(afterMig.records.length, 1)
  })
}

// ---------------------------------------------------------------------------
// 4. Write breakpoints (real SIGKILL at every phase) + fault injections
// ---------------------------------------------------------------------------
for (const backend of BACKENDS) {
  test(`matrix 4 (${backend}): write SIGKILL breakpoints, idempotent op_id, param-mismatch rejection and fault injection`, { timeout: 30000 }, async t => {
    const w = await workspace(t)
    const svc = memoryService(t, w, backend)
    const base = await svc.save(w.project, { ...fact, key: 'bp-key', summary: 'BASE_V1_INTACT' }, 's0')
    const healthySibling = await svc.save(w.project, { ...fact, key: 'sibling-ok', title: 'Healthy sibling', summary: 'SIBLING_UNAFFECTED_MARKER' }, 's0')
    assert.equal(healthySibling.outcome, 'COMMITTED')
    await svc.close()

    const crashWriteScript = `
      const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
      const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
      const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
      const { MarkdownStore } = await import(${JSON.stringify(libUrl + 'stores/markdown-store.js')})
      const [backend, phase, db, vault, state, project, argsJson] = process.argv.slice(1)
      const scanner = new SecretScanner()
      const hook = async (hit) => {
        if (hit !== phase) return
        process.stdout.write('READY:' + hit + '\\n')
        await new Promise(() => {})
      }
      const svc = new MemoryService({
        scanner, stateDir: state, onLedgerPhase: hook,
        sqlite: () => new SqliteStore(db, { onWritePhase: hook }),
        markdown: backend === 'markdown' ? () => new MarkdownStore({ root: vault, stateDir: state, scanner, onWritePhase: hook }) : null,
      })
      await svc.save(project, JSON.parse(argsJson), 'crash-proc')
      await svc.close()
    `

    // 4a. before-prepare SIGKILL: clean pre-state, no ledger op.
    const args1 = { ...fact, key: 'bp-key', summary: 'UPDATE_BEFORE_PREPARE', expected_revision: base.revision, expected_revision_token: base.revision_token, operation_id: 'op_before_prepare_01' }
    await spawnAndKillAtPhase(crashWriteScript, [backend, 'before-prepare', w.database, w.vault, w.state, w.project, JSON.stringify(args1)], 'READY:before-prepare')
    const s1 = memoryService(t, w, backend)
    assert.equal((await s1.operationStatus(w.project, 'op_before_prepare_01')).found, false)
    assert.match((await s1.search(w.project, 'bp-key')).records[0].summary, /BASE_V1_INTACT/)
    await s1.close()

    // 4b. after-prepare-before-publish SIGKILL: pending key excluded & degraded, sibling unaffected, param-change rejected, reconcile -> NOT_APPLIED keeping pre-state!
    const args2 = { ...fact, key: 'bp-key', summary: 'UPDATE_AFTER_PREPARE', expected_revision: base.revision, expected_revision_token: base.revision_token, operation_id: 'op_after_prepare_02' }
    await spawnAndKillAtPhase(crashWriteScript, [backend, 'after-prepare-before-publish', w.database, w.vault, w.state, w.project, JSON.stringify(args2)], 'READY:after-prepare-before-publish')
    const s2 = memoryService(t, w, backend)
    const pendingSearch = await s2.search(w.project, 'bp-key')
    assert.equal(pendingSearch.status, 'degraded')
    assert.deepEqual(pendingSearch.records, [], 'pending key must not recall old or new content')
    const sibSearch = await s2.search(w.project, 'SIBLING_UNAFFECTED_MARKER')
    assert.equal(sibSearch.status, 'ok', 'unaffected sibling key stays searchable')
    assert.equal(sibSearch.records[0].key, 'sibling-ok')
    // Same op_id with DIFFERENT summary must be rejected (OPERATION_CONFLICT)!
    await assert.rejects(
      s2.save(w.project, { ...args2, summary: 'TAMPERED_SUMMARY' }, 's2'),
      error => error.code === 'OPERATION_CONFLICT',
    )
    const rec2 = await s2.reconcileOperation(w.project, 'op_after_prepare_02')
    assert.equal(rec2.outcome, 'NOT_APPLIED')
    assert.match((await s2.search(w.project, 'bp-key')).records[0].summary, /BASE_V1_INTACT/, 'revoking unpublished intent preserves pre-state')
    await s2.close()

    // 4c. after-publish-before-finalize SIGKILL: backend published, ledger not yet finalized -> reconcile finalizes COMMITTED without duplicate write!
    const args3 = { ...fact, key: 'bp-key', summary: 'UPDATE_AFTER_PUBLISH', expected_revision: base.revision, expected_revision_token: base.revision_token, operation_id: 'op_after_publish_03' }
    await spawnAndKillAtPhase(crashWriteScript, [backend, 'after-publish-before-finalize', w.database, w.vault, w.state, w.project, JSON.stringify(args3)], 'READY:after-publish-before-finalize')
    const s3 = memoryService(t, w, backend)
    assert.equal((await s3.search(w.project, 'bp-key')).status, 'degraded')
    const resumed3 = await s3.save(w.project, args3, 's3')
    assert.equal(resumed3.outcome, 'COMMITTED')
    assert.equal(resumed3.operation_id, 'op_after_publish_03')
    const live3 = await s3.search(w.project, 'bp-key')
    assert.equal(live3.status, 'ok')
    assert.match(live3.records[0].summary, /UPDATE_AFTER_PUBLISH/)
    // Replaying same op_id again returns original receipt with zero duplicate write!
    const replay3 = await s3.save(w.project, args3, 's3')
    assert.equal(replay3.idempotent_replay, true)
    assert.equal(replay3.revision, resumed3.revision)
    await s3.close()

    // 4d. after-finalize-before-return SIGKILL: committed in ledger & backend, response lost -> same op_id returns receipt, old token conflicts!
    const args4 = { ...fact, key: 'bp-key', summary: 'UPDATE_AFTER_FINALIZE', expected_revision: live3.records[0].revision, expected_revision_token: live3.records[0].revision_token, operation_id: 'op_after_finalize_04' }
    await spawnAndKillAtPhase(crashWriteScript, [backend, 'after-finalize-before-return', w.database, w.vault, w.state, w.project, JSON.stringify(args4)], 'READY:after-finalize-before-return')
    const s4 = memoryService(t, w, backend)
    const replay4 = await s4.save(w.project, args4, 's4')
    assert.equal(replay4.outcome, 'COMMITTED')
    assert.equal(replay4.idempotent_replay, true)
    await assert.rejects(
      s4.save(w.project, { ...fact, key: 'bp-key', summary: 'STALE_AFTER_FINALIZE', expected_revision: live3.records[0].revision, expected_revision_token: live3.records[0].revision_token }, 's4'),
      error => error.code === 'REVISION_CONFLICT',
    )
    await s4.close()

    // 4e. Post-commit index/cleanup failure returns COMMITTED_PENDING (never generic NOT_APPLIED failure)!
    const scanner = new SecretScanner()
    cleanup(t, () => scanner.close())
    const cleanupFailSvc = new MemoryService({
      scanner, stateDir: w.state,
      sqlite: () => new SqliteStore(w.database),
      markdown: backend === 'markdown' ? () => new MarkdownStore({ root: w.vault, stateDir: w.state, scanner }) : null,
      onPostCommitCleanup: async () => { throw Object.assign(new Error('derived index disk full'), { code: 'ENOSPC' }) },
    })
    cleanup(t, () => cleanupFailSvc.close())
    const pendingRes = await cleanupFailSvc.save(w.project, { ...fact, key: 'cleanup-pending', summary: 'WRITTEN_DESPITE_INDEX_FAIL' }, 's5')
    assert.equal(pendingRes.outcome, 'COMMITTED_PENDING')
    assert.equal(pendingRes.written, true)
    assert.match(pendingRes.warning, /index|cleanup/i)
    assert.equal((await cleanupFailSvc.search(w.project, 'WRITTEN_DESPITE_INDEX_FAIL')).status, 'ok')

    // 4f. Markdown external edit while PREPARED op is pending -> reconcile marks OUTCOME_UNKNOWN and preserves external edit!
    if (backend === 'markdown') {
      const cur = (await cleanupFailSvc.search(w.project, 'bp-key')).records[0]
      const argsExt = { ...fact, key: 'bp-key', summary: 'PENDING_UPDATE_EXT', expected_revision: cur.revision, expected_revision_token: cur.revision_token, operation_id: 'op_ext_edit_05' }
      await spawnAndKillAtPhase(crashWriteScript, [backend, 'after-prepare-before-publish', w.database, w.vault, w.state, w.project, JSON.stringify(argsExt)], 'READY:after-prepare-before-publish')
      const notePath = cur.path
      const raw = await readFile(notePath, 'utf8')
      await writeFile(notePath, raw.replace('UPDATE_AFTER_FINALIZE', 'EXTERNAL_HUMAN_EDIT_MUST_SURVIVE'))
      const extHash = await sha(notePath)
      const sExt = memoryService(t, w, backend)
      await assert.rejects(sExt.reconcileOperation(w.project, 'op_ext_edit_05'), error => error.code === 'OUTCOME_UNKNOWN')
      assert.equal(await sha(notePath), extHash, 'external edit must NEVER be overwritten or rolled back by old history')
      assert.equal((await sExt.operationStatus(w.project, 'op_ext_edit_05')).outcome, 'OUTCOME_UNKNOWN')
      await sExt.close()
    }

    // 4g. Unwritable / corrupt ledger fails closed without mutating backend!
    const badState = join(w.dir, 'unwritable-state')
    const badDb = join(w.dir, 'unwritable-store.sqlite')
    const badVault = join(w.dir, 'unwritable-vault')
    await mkdir(badState, { recursive: true })
    await mkdir(badVault, { recursive: true })
    await chmod(badState, 0o500)
    t.after(() => chmod(badState, 0o700).catch(() => {}))
    const unwriteSvc = memoryService(t, { ...w, database: badDb, vault: badVault, state: badState }, backend)
    await assert.rejects(
      unwriteSvc.save(w.project, { ...fact, key: 'cannot-write-ledger' }, 's'),
      error => error.code === 'LEDGER_UNWRITABLE' && error.outcome === 'NOT_APPLIED',
    )
    await unwriteSvc.close()
    // Pairing the already-managed store with a different empty stateDir is rejected with STATE_REQUIRED.
    const mismatchedStateSvc = memoryService(t, { ...w, state: badState }, backend)
    await assert.rejects(
      mismatchedStateSvc.save(w.project, { ...fact, key: 'mismatched-state-dir' }, 's'),
      error => error.code === 'STATE_REQUIRED' && error.outcome === 'NOT_APPLIED',
    )
    await mismatchedStateSvc.close()
  })
}

// ---------------------------------------------------------------------------
// 5. Legacy-only delete breakpoints (SQLite + Markdown cross-volume) + negative cases
// ---------------------------------------------------------------------------
for (const backend of BACKENDS) {
  test(`matrix 5 (${backend}): legacy-only delete SIGKILL breakpoints, cross-volume recovery, 0.6 visibility and negative guards`, { timeout: 30000 }, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, `m5-${backend}`, ['wt1', 'wt2'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(worktrees.wt1)
    const wt2Scope = await projectScope(worktrees.wt2)

    const seedLegacy = async (key, marker) => {
      if (backend === 'sqlite') {
        seedSqliteRow(w.database, worktrees.wt1, key, { revision: 1, title: `Legacy ${key}`, summary: marker })
        return null
      }
      return seedMarkdownNote(w.vault, worktrees.wt1, key, { title: `Legacy ${key}`, summary: marker })
    }

    const crashDeleteScript = `
      const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
      const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
      const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
      const { MarkdownStore } = await import(${JSON.stringify(libUrl + 'stores/markdown-store.js')})
      const [backend, phase, simulateExdev, db, vault, state, scopeJson, argsJson] = process.argv.slice(1)
      const scanner = new SecretScanner()
      const onDeletePhase = async (hit) => {
        if (hit !== phase) return
        process.stdout.write('READY:' + hit + '\\n')
        await new Promise(() => {})
      }
      const exdevRename = async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }) }
      const svc = new MemoryService({
        scanner, stateDir: state, onDeletePhase,
        sqlite: () => new SqliteStore(db),
        markdown: backend === 'markdown' ? () => new MarkdownStore({
          root: vault, stateDir: state, scanner,
          ...(simulateExdev === '1' ? { renameFile: exdevRename } : {}),
        }) : null,
      })
      await svc.forget(JSON.parse(scopeJson), JSON.parse(argsJson))
      await svc.close()
    `

    // Seed an unaffected sibling key to verify isolation during pending delete.
    const svc = memoryService(t, w, backend)
    await svc.save(mainScope, { ...fact, key: 'healthy-keep', title: 'Keep me', summary: 'HEALTHY_KEEP_MARKER' }, 's0')
    await svc.close()

    // 5a. Legacy-only delete killed at after-hide-before-remove:
    //     hidden from 0.7 search/include_stale/empty/wt2 with status='degraded' ('delete-pending'),
    //     retrying with ORIGINAL legacy token completes physical removal (never touches primary!),
    //     and 0.6 read confirms physical removal!
    const pathA = await seedLegacy('leg-del-a', 'LEG_DEL_A_MARKER')
    const sRead = memoryService(t, w, backend, { readOnly: true })
    const foundA = (await sRead.search(wt1Scope, 'LEG_DEL_A_MARKER')).records[0]
    await sRead.close()

    const delArgsA = { key: 'leg-del-a', expected_revision: foundA.revision, expected_revision_token: foundA.revision_token }
    await spawnAndKillAtPhase(
      crashDeleteScript,
      [backend, 'after-hide-before-remove', '0', w.database, w.vault, w.state, JSON.stringify(wt1Scope), JSON.stringify(delArgsA)],
      'READY:after-hide-before-remove',
    )

    // Verify read-only inspection does not modify ledger or store bytes!
    const sCheck = memoryService(t, w, backend, { readOnly: true })
    const lp = sCheck.ledgerPath(mainRepo)
    const ledgerHashBeforeRo = await sha(lp)
    for (const q of ['LEG_DEL_A_MARKER', '']) {
      const res = await sCheck.search(wt1Scope, q, { includeStale: true })
      assert(!JSON.stringify(res.records).includes('LEG_DEL_A_MARKER'), 'hidden legacy key must not resurface while delete is pending')
      assert.equal(res.status, 'degraded')
      assert.equal(res.diagnostics.degraded, 'delete-pending')
    }
    const wt2Check = await sCheck.search(wt2Scope, 'LEG_DEL_A_MARKER', { includeStale: true })
    assert.deepEqual(wt2Check.records, [])
    assert.equal(wt2Check.status, 'degraded')
    const healthyCheck = await sCheck.search(mainScope, 'HEALTHY_KEEP_MARKER')
    assert.equal(healthyCheck.status, 'ok')
    assert.equal(healthyCheck.records[0].key, 'healthy-keep')
    await sCheck.close()
    assert.equal(await sha(lp), ledgerHashBeforeRo, 'read-only check during pending delete must keep ledger byte-identical')

    // Retry with original legacy token finishes physical removal!
    const sResume = memoryService(t, w, backend)
    const resumedA = await sResume.forget(wt1Scope, delArgsA)
    assert.equal(resumedA.outcome, 'COMMITTED')
    assert.equal(resumedA.forgotten, 'leg-del-a')
    // Physical removal verified (what 0.6 would see):
    if (backend === 'sqlite') {
      const rawDb = new DatabaseSync(w.database, { readOnly: true })
      assert.equal(rawDb.prepare('SELECT count(*) AS n FROM memories WHERE project=? AND key=?').get(worktrees.wt1, 'leg-del-a').n, 0)
      rawDb.close()
    } else {
      await assert.rejects(stat(pathA), { code: 'ENOENT' })
      assert.match(await readFile(resumedA.recoverable_at, 'utf8'), /LEG_DEL_A_MARKER/)
    }
    // Recreating same key in primary succeeds cleanly; replaying old delete token conflicts and never harms new key!
    const newA = await sResume.save(mainScope, { ...fact, key: 'leg-del-a', summary: 'NEW_PRIMARY_AFTER_LEG_DEL' }, 's2')
    assert.equal(newA.outcome, 'COMMITTED')
    await assert.rejects(sResume.forget(wt1Scope, delArgsA), error => error.code === 'REVISION_CONFLICT')
    assert.match((await sResume.search(mainScope, 'leg-del-a')).records[0].summary, /NEW_PRIMARY_AFTER_LEG_DEL/)
    await sResume.close()

    // 5b. Crash AFTER physical remove, BEFORE ledger finalize!
    await seedLegacy('leg-del-b', 'LEG_DEL_B_MARKER')
    const sReadB = memoryService(t, w, backend)
    const foundB = (await sReadB.search(wt1Scope, 'LEG_DEL_B_MARKER')).records[0]
    await sReadB.close()
    const delArgsB = { key: 'leg-del-b', expected_revision: foundB.revision, expected_revision_token: foundB.revision_token, operation_id: 'del_leg_b_post_remove' }
    await spawnAndKillAtPhase(
      crashDeleteScript,
      [backend, 'after-remove-before-finalize', '0', w.database, w.vault, w.state, JSON.stringify(wt1Scope), JSON.stringify(delArgsB)],
      'READY:after-remove-before-finalize',
    )
    const sResB = memoryService(t, w, backend)
    const doneB = await sResB.forget(wt1Scope, delArgsB)
    assert.equal(doneB.outcome, 'COMMITTED')
    assert.equal((await sResB.search(wt1Scope, 'LEG_DEL_B_MARKER')).status, 'no-match')
    await sResB.close()

    // 5c. Markdown cross-volume (EXDEV) crash between trash publish and source unlink + corrupt trash negative test!
    if (backend === 'markdown') {
      const pathC = await seedLegacy('leg-del-xvol', 'LEG_XVOL_MARKER')
      const sReadC = memoryService(t, w, backend)
      const foundC = (await sReadC.search(wt1Scope, 'LEG_XVOL_MARKER')).records[0]
      await sReadC.close()
      const delArgsC = { key: 'leg-del-xvol', expected_revision: foundC.revision, expected_revision_token: foundC.revision_token, operation_id: 'del_xvol_recover_01' }
      await spawnAndKillAtPhase(
        crashDeleteScript,
        [backend, 'after-crossvol-publish', '1', w.database, w.vault, w.state, JSON.stringify(wt1Scope), JSON.stringify(delArgsC)],
        'READY:after-crossvol-publish',
      )
      // Both source and verified trash exist now!
      assert(await stat(pathC))
      const trashC = join(w.state, 'trash', 'del_xvol_recover_01-leg-del-xvol.md')
      assert.equal(await sha(trashC), await sha(pathC))
      const sResC = memoryService(t, w, backend)
      const doneC = await sResC.forget(wt1Scope, delArgsC)
      assert.equal(doneC.outcome, 'COMMITTED')
      await assert.rejects(stat(pathC), { code: 'ENOENT' }, 'verified source removed on cross-volume recovery')
      assert(await stat(trashC), 'trash copy preserved')
      await sResC.close()

      // Negative: corrupt trash copy during cross-volume interrupt -> MUST REFUSE deleting source!
      const pathBad = await seedLegacy('leg-del-xvol-bad', 'LEG_XVOL_BAD_MARKER')
      const sReadBad = memoryService(t, w, backend)
      const foundBad = (await sReadBad.search(wt1Scope, 'LEG_XVOL_BAD_MARKER')).records[0]
      await sReadBad.close()
      const delArgsBad = { key: 'leg-del-xvol-bad', expected_revision: foundBad.revision, expected_revision_token: foundBad.revision_token, operation_id: 'del_xvol_corrupt_01' }
      await spawnAndKillAtPhase(
        crashDeleteScript,
        [backend, 'after-crossvol-publish', '1', w.database, w.vault, w.state, JSON.stringify(wt1Scope), JSON.stringify(delArgsBad)],
        'READY:after-crossvol-publish',
      )
      const trashBad = join(w.state, 'trash', 'del_xvol_corrupt_01-leg-del-xvol-bad.md')
      await writeFile(trashBad, 'TRUNCATED_CORRUPT_TRASH')
      const srcHashBad = await sha(pathBad)
      const sResBad = memoryService(t, w, backend)
      await assert.rejects(sResBad.forget(wt1Scope, delArgsBad), error => error.code === 'OUTCOME_UNKNOWN')
      assert.equal(await sha(pathBad), srcHashBad, 'corrupt trash copy must NEVER allow source deletion')
      await sResBad.close()
    }

    // 5d. Negative: source modified externally during interrupted delete -> MUST STOP and preserve modified source!
    const pathMod = await seedLegacy('leg-del-mod', 'LEG_MOD_BEFORE')
    const sReadMod = memoryService(t, w, backend)
    const foundMod = (await sReadMod.search(wt1Scope, 'LEG_MOD_BEFORE')).records[0]
    await sReadMod.close()
    const delArgsMod = { key: 'leg-del-mod', expected_revision: foundMod.revision, expected_revision_token: foundMod.revision_token, operation_id: 'del_mod_src_01' }
    await spawnAndKillAtPhase(
      crashDeleteScript,
      [backend, 'after-hide-before-remove', '0', w.database, w.vault, w.state, JSON.stringify(wt1Scope), JSON.stringify(delArgsMod)],
      'READY:after-hide-before-remove',
    )
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w.database)
      db.prepare('UPDATE memories SET summary=? WHERE project=? AND key=?').run('LEG_MOD_EXTERNALLY_CHANGED', worktrees.wt1, 'leg-del-mod')
      db.close()
    } else {
      await writeFile(pathMod, (await readFile(pathMod, 'utf8')).replace('LEG_MOD_BEFORE', 'LEG_MOD_EXTERNALLY_CHANGED'))
    }
    const sResMod = memoryService(t, w, backend)
    await assert.rejects(sResMod.forget(wt1Scope, delArgsMod), error => error.code === 'OUTCOME_UNKNOWN')
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w.database, { readOnly: true })
      assert.equal(db.prepare('SELECT summary FROM memories WHERE project=? AND key=?').get(worktrees.wt1, 'leg-del-mod').summary, 'LEG_MOD_EXTERNALLY_CHANGED')
      db.close()
    } else {
      assert.match(await readFile(pathMod, 'utf8'), /LEG_MOD_EXTERNALLY_CHANGED/)
    }
    await sResMod.close()

    // 5e. Negative: missing ledger (deleted stateDir/ledger) with active epoch token refuses cleanup!
    const pathLost = await seedLegacy('leg-del-lost-ledger', 'LEG_LOST_LEDGER_MARKER')
    const sReadLost = memoryService(t, w, backend)
    const foundLost = (await sReadLost.search(wt1Scope, 'LEG_LOST_LEDGER_MARKER')).records[0]
    const lpToDelete = sReadLost.ledgerPath(mainRepo)
    await sReadLost.close()
    await unlink(lpToDelete)
    const sLost = memoryService(t, w, backend)
    await assert.rejects(
      sLost.forget(wt1Scope, 'leg-del-lost-ledger', foundLost.revision, foundLost.revision_token),
      error => error.code === 'LEDGER_MISSING',
    )
    if (backend === 'markdown') assert(await stat(pathLost), 'legacy file untouched when ledger is missing')
    await sLost.close()
  })
}

// ---------------------------------------------------------------------------
// 6. Controlled store epoch refresh (0.6 return) + PTC structured result check
// ---------------------------------------------------------------------------
test('matrix 6: controlled refreshStoreEpoch expires all prior client tokens and PTC preserves revision_token/outcome', { timeout: 15000 }, async t => {
  await isolateHome(t); crashCanary(t)
  const w = await workspace(t)
  const svc = memoryService(t, w, 'sqlite')
  const saved = await svc.save(w.project, { ...fact, key: 'epoch-key', summary: 'Before rollback.' }, 's1')
  const refreshed = await svc.refreshStoreEpoch(w.project)
  assert.equal(refreshed.epoch_number, 2)
  assert.notEqual(refreshed.store_epoch, '')

  // Pre-refresh token is immediately rejected!
  await assert.rejects(
    svc.save(w.project, { ...fact, key: 'epoch-key', summary: 'Stale epoch write.', expected_revision: saved.revision, expected_revision_token: saved.revision_token }, 's2'),
    error => error.code === 'REVISION_CONFLICT',
  )
  await assert.rejects(
    svc.forget(w.project, 'epoch-key', saved.revision, saved.revision_token),
    error => error.code === 'REVISION_CONFLICT',
  )
  // Re-searching obtains a fresh epoch-2 token that works!
  const fresh = (await svc.search(w.project, 'epoch-key')).records[0]
  const updated = await svc.save(w.project, { ...fact, key: 'epoch-key', summary: 'After epoch refresh.', expected_revision: fresh.revision, expected_revision_token: fresh.revision_token }, 's2')
  assert.equal(updated.outcome, 'COMMITTED')
  await svc.close()

  // Also test migrate.mjs --refresh-epoch CLI.
  const migrateScript = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))
  const { stdout } = await execFileAsync(process.execPath, [
    migrateScript, '--refresh-epoch', '--project', w.project, '--backend', 'sqlite', '--state-dir', w.state, '--database', w.database,
  ])
  const parsed = JSON.parse(stdout)
  assert.equal(parsed.refreshed, true)
  assert.equal(parsed.epoch_number, 3)

  // Verify PTC run_code preserves structured revision_token, operation_id and outcome.
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  let ptcObserved = null
  ctx.provide('ptcRuntime', {
    language: 'typescript',
    retainsState: false,
    resolve: spec => ({ ...spec, timeoutMs: 5000 }),
    async run(spec) {
      const fns = spec.bindings[0].functions
      const unwrap = v => v && typeof v === 'object' && 'value' in v ? v.value : v
      const created = unwrap(await fns.project_memory_save({
        key: 'ptc-token-key', title: 'PTC token check', kind: 'fact',
        summary: 'Initial PTC record.', evidence: 'PTC test.', files: [],
      }))
      const found = unwrap(await fns.project_memory_search({ query: 'ptc-token-key' }))
      const upd = unwrap(await fns.project_memory_save({
        key: 'ptc-token-key', title: 'PTC token check', kind: 'fact',
        summary: 'Updated PTC record.', evidence: 'PTC test.', files: [],
        expected_revision: found.records[0].revision,
        expected_revision_token: found.records[0].revision_token,
      }))
      const removed = unwrap(await fns.project_memory_forget({
        key: 'ptc-token-key',
        expected_revision: upd.revision,
        expected_revision_token: upd.revision_token,
      }))
      ptcObserved = { created, found: found.records[0], upd, removed }
      return { output: [{ type: 'text', text: JSON.stringify({ ok: true }) }], outputTruncated: false }
    },
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'ptc' } })
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { database: join(w.dir, 'ptc.sqlite'), basicMemoryConfig: join(w.dir, 'ptc-state'), knowledgeRoot: '', betterleaksCommand: '', projectRoot: '' })
  const agent = await harness.create('ptc-token-agent', { provider: 'test', model: 'test' }, { cwd: w.project })
  const res = await callTool(ctx, agent, 'run_code', { description: 'Verify structured tokens in PTC', code: '/* mock */' })
  assert.equal(res.isError, false, JSON.stringify(res.content))
  assert(ptcObserved.created.revision_token.startsWith('rt1.'))
  assert.equal(ptcObserved.created.outcome, 'COMMITTED')
  assert(ptcObserved.found.revision_token.startsWith('rt1.'))
  assert.equal(ptcObserved.upd.outcome, 'COMMITTED')
  assert.equal(ptcObserved.removed.outcome, 'COMMITTED')
})

const baseline06Dir = process.env.DSH_RELINK_BASELINE_DIR
for (const backend of BACKENDS) {
  test(`matrix 7 (${backend}): real 0.6.0-beta.2 dual-worktree generation, collision, legacy-only delete visibility and 0.6->0.7->0.6->0.7 round-trip`, {
    skip: !baseline06Dir && 'Set DSH_RELINK_BASELINE_DIR to a 0.6.0-beta.2 checkout directory',
    timeout: 30000,
  }, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees } = await createGitRepoWithWorktrees(w.dir, `m7-${backend}`, ['wt1', 'wt2'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(worktrees.wt1)
    const wt2Scope = await projectScope(worktrees.wt2)

    const baseUrl = pathToFileURL(baseline06Dir).href.replace(/\/$/, '')
    const { projectRoot: oldProjectRoot } = await import(`${baseUrl}/lib/core/scope.js`)
    const { MemoryService: OldService } = await import(`${baseUrl}/lib/core/service.js`)
    const { SecretScanner: OldScanner } = await import(`${baseUrl}/lib/core/secrets.js`)
    const { SqliteStore: OldSqlite } = await import(`${baseUrl}/lib/stores/sqlite-store.js`)
    const { MarkdownStore: OldMarkdown } = await import(`${baseUrl}/lib/stores/markdown-store.js`)

    const makeOldSvc = () => {
      const sc = new OldScanner()
      const sv = new OldService({
        scanner: sc,
        sqlite: () => new OldSqlite(w.database),
        markdown: backend === 'markdown' ? () => new OldMarkdown({ root: w.vault, stateDir: w.state, scanner: sc }) : null,
      })
      return { sv, close: async () => { await sv.close(); sc.close() } }
    }

    // 1. Generate two linked worktrees with the SAME key, DIFFERENT values and SAME integer revision (1 in SQLite) using real 0.6 core!
    const oldWt1 = await oldProjectRoot(worktrees.wt1)
    const oldWt2 = await oldProjectRoot(worktrees.wt2)
    assert.equal(oldWt1, worktrees.wt1)
    assert.equal(oldWt2, worktrees.wt2)
    const old1 = makeOldSvc()
    const sWt1 = await old1.sv.save(oldWt1, { key: 'real06-collide', title: 'Real 0.6 wt1', kind: 'fact', summary: 'REAL06_WT1_ALPHA', evidence: '0.6 wt1.', files: [] }, 's06-1')
    const sWt2 = await old1.sv.save(oldWt2, { key: 'real06-collide', title: 'Real 0.6 wt2', kind: 'fact', summary: 'REAL06_WT2_BETA', evidence: '0.6 wt2.', files: [] }, 's06-2')
    const sLegOnly = await old1.sv.save(oldWt1, { key: 'real06-leg-del', title: 'Real 0.6 legacy only', kind: 'fact', summary: 'REAL06_LEG_DELETE_ME', evidence: '0.6 wt1.', files: [] }, 's06-3')
    if (backend === 'sqlite') {
      assert.equal(sWt1.revision, 1)
      assert.equal(sWt2.revision, 1)
    }
    assert(sLegOnly.key === 'real06-leg-del')
    await old1.close()

    // 2. Enter 0.7: verify distinct tokens, KEY_CONFLICT refusal, explicit migration, and legacy-only physical deletion!
    const v07 = memoryService(t, w, backend)
    const found1 = await v07.search(wt1Scope, 'REAL06_WT1_ALPHA')
    const found2 = await v07.search(wt2Scope, 'REAL06_WT2_BETA')
    assert.equal(found1.status, 'degraded')
    assert.equal(found1.diagnostics.degraded, 'key-conflict')
    const tok1 = found1.records[0].revision_token
    const tok2 = found2.records[0].revision_token
    assert.notEqual(tok1, tok2)
    assert(!JSON.stringify(found1).includes('REAL06_WT2_BETA'))
    assert(!JSON.stringify(found2).includes('REAL06_WT1_ALPHA'))

    await assert.rejects(
      v07.save(wt1Scope, { key: 'real06-collide', title: 'Blocked', kind: 'fact', summary: 'No resolution.', evidence: 'e.', files: [], expected_revision: found1.records[0].revision, expected_revision_token: tok1 }, 's07'),
      error => error.code === 'KEY_CONFLICT',
    )
    const migrated = await v07.save(wt1Scope, {
      key: 'real06-collide', title: 'Migrated real 0.6', kind: 'fact',
      summary: 'V07_MIGRATED_CANONICAL', evidence: 'Migrated.', files: [],
      expected_revision: found1.records[0].revision,
      expected_revision_token: tok1,
      conflict_resolution: 'select_source',
    }, 's07')
    assert.equal(migrated.outcome, 'COMMITTED')

    // Old numbers, mixed pairs, old tokens cannot mutate or delete migrated record.
    await assert.rejects(v07.save(mainScope, { key: 'real06-collide', title: 'X', kind: 'fact', summary: 'BAD', evidence: 'e', files: [], expected_revision: migrated.revision }, 'atk'), error => error.code === 'REVISION_TOKEN_REQUIRED')
    await assert.rejects(v07.save(mainScope, { key: 'real06-collide', title: 'X', kind: 'fact', summary: 'BAD', evidence: 'e', files: [], expected_revision: migrated.revision, expected_revision_token: tok1 }, 'atk'), error => error.code === 'REVISION_CONFLICT')
    await assert.rejects(v07.forget(mainScope, 'real06-collide', migrated.revision, tok2), error => error.code === 'REVISION_CONFLICT')

    // Authorized legacy-only deletion removes real06-leg-del physically so 0.6 no longer sees it!
    const foundLegOnly = (await v07.search(wt1Scope, 'REAL06_LEG_DELETE_ME')).records[0]
    const delLeg = await v07.forget(wt1Scope, 'real06-leg-del', foundLegOnly.revision, foundLegOnly.revision_token)
    assert.equal(delLeg.outcome, 'COMMITTED')
    await v07.close()

    // 3. Controlled rollback to real 0.6: reads canonical record written by 0.7, sees legacy-only deleted key is GONE, writes an update in 0.6!
    const old2 = makeOldSvc()
    assert.deepEqual((await old2.sv.search(oldWt1, 'REAL06_LEG_DELETE_ME')).records, [], 'completed legacy-only delete must be absent from 0.6 active reads')
    const mainIn06 = (await old2.sv.search(mainRepo, 'V07_MIGRATED_CANONICAL')).records[0]
    assert.equal(mainIn06.key, 'real06-collide')
    await old2.sv.save(mainRepo, {
      key: 'real06-collide', title: 'Updated in 0.6', kind: 'fact',
      summary: 'V06_UPDATED_DURING_ROLLBACK', evidence: '0.6 rollback write.', files: [],
      expected_revision: mainIn06.revision,
    }, 's06-rb')
    await old2.close()

    // 4. Controlled return to 0.7: refreshStoreEpoch expires all prior 0.7 tokens, fresh search reads 0.6 update cleanly!
    const v07Return = memoryService(t, w, backend)
    const ref = await v07Return.refreshStoreEpoch(mainScope)
    assert.equal(ref.epoch_number, 2)
    await assert.rejects(
      v07Return.save(mainScope, { key: 'real06-collide', title: 'Stale', kind: 'fact', summary: 'STALE', evidence: 'e', files: [], expected_revision: migrated.revision, expected_revision_token: migrated.revision_token }, 's07-stale'),
      error => error.code === 'REVISION_CONFLICT',
    )
    const latest = (await v07Return.search(mainScope, 'V06_UPDATED_DURING_ROLLBACK')).records[0]
    assert.equal(latest.key, 'real06-collide')
    const finalUpd = await v07Return.save(mainScope, {
      key: 'real06-collide', title: 'Back in 0.7', kind: 'fact',
      summary: 'V07_POST_ROUNDTRIP_FINAL', evidence: 'Returned cleanly.', files: [],
      expected_revision: latest.revision,
      expected_revision_token: latest.revision_token,
    }, 's07-return')
    assert.equal(finalUpd.outcome, 'COMMITTED')
    await v07Return.close()
  })
}

// =========================================================================
// 8. REMEDIATION REGRESSIONS (F1-F5a from independent beta.2 audit)
// =========================================================================

for (const backend of BACKENDS) {
  test(`matrix 8 (${backend}): select_source over existing primary (F1), cross-session op_id resume (F2), pre-epoch missing-ledger guard (F3), malformed-token zero-write (F5a)`, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees: { wt1 } } = await createGitRepoWithWorktrees(w.dir, 'f123', ['wt1'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(wt1)

    // --- F5a: Malformed expected_revision_token rejects BEFORE creating/opening missing SQLite DB ---
    if (backend === 'sqlite') {
      const freshDb = join(w.dir, 'f5a-never-created.sqlite')
      const freshState = join(w.dir, 'f5a-state')
      const svc0 = new MemoryService({
        scanner: new SecretScanner(),
        stateDir: freshState,
        sqlite: () => new SqliteStore(freshDb),
        sqliteReadOnly: () => new SqliteStore(freshDb, { readOnly: true }),
      })
      cleanup(t, () => svc0.close())
      await assert.rejects(
        svc0.save(mainScope, { ...fact, key: 'bad-tok', expected_revision: 1, expected_revision_token: 'rt1.not_valid_base64!!!' }, 's'),
        error => error.code === 'REVISION_CONFLICT',
      )
      await assert.rejects(
        svc0.forget(mainScope, 'bad-tok', 1, 'rt1.not_valid_base64!!!'),
        error => error.code === 'REVISION_CONFLICT',
      )
      await assert.rejects(stat(freshDb), { code: 'ENOENT' }, 'malformed token must not create SQLite file')
      await assert.rejects(stat(freshState), { code: 'ENOENT' }, 'malformed token must not create stateDir')
    }

    // --- F1: select_source choosing legacy worktree copy when canonical primary ALREADY exists ---
    if (backend === 'sqlite') {
      seedSqliteRow(w.database, wt1, 'f1-conflict', { summary: 'WT1_LEGACY_WINNER', revision: 1 })
    } else {
      await seedMarkdownNote(w.vault, wt1, 'f1-conflict', { summary: 'WT1_LEGACY_WINNER' })
    }
    const svcProbe = memoryService(t, w, backend)
    const legFound = (await svcProbe.search(wt1Scope, 'WT1_LEGACY_WINNER')).records[0]
    assert(legFound?.revision_token, 'must read legacy token before primary exists')
    await svcProbe.close()

    // Now seed canonical primary for the same key (creating dual-copy conflict with existing primary).
    if (backend === 'sqlite') {
      seedSqliteRow(w.database, mainRepo, 'f1-conflict', { summary: 'MAIN_PRIMARY_LOSER', revision: 1 })
    } else {
      await seedMarkdownNote(w.vault, mainRepo, 'f1-conflict', { summary: 'MAIN_PRIMARY_LOSER' })
    }

    const svcF1 = memoryService(t, w, backend)
    // Without select_source, must reject with KEY_CONFLICT.
    await assert.rejects(
      svcF1.save(wt1Scope, {
        key: 'f1-conflict', title: 'Blocked', kind: 'fact', summary: 'NO_SEL', evidence: 'e.', files: [],
        expected_revision: legFound.revision, expected_revision_token: legFound.revision_token,
      }, 's-f1'),
      error => error.code === 'KEY_CONFLICT',
    )
    // With select_source choosing the legacy worktree copy over existing primary, must SUCCEED!
    const resolved = await svcF1.save(wt1Scope, {
      key: 'f1-conflict', title: 'Resolved from wt1', kind: 'fact',
      summary: 'F1_LEGACY_WON_OVER_PRIMARY', evidence: 'Explicit selection.', files: [],
      expected_revision: legFound.revision,
      expected_revision_token: legFound.revision_token,
      conflict_resolution: 'select_source',
    }, 's-f1')
    assert.equal(resolved.outcome, 'COMMITTED')
    const lsF1 = await svcF1.ledgerStatus(mainScope)
    assert.deepEqual(lsF1.isolated_keys, [], 'select_source over existing primary must not isolate key')
    const afterF1 = await svcF1.search(mainScope, 'F1_LEGACY_WON_OVER_PRIMARY')
    assert.equal(afterF1.status, 'ok')
    assert.equal(afterF1.records[0].key, 'f1-conflict')
    // Follow-up update with the returned token works normally!
    const followF1 = await svcF1.save(mainScope, {
      key: 'f1-conflict', title: 'Follow-up after F1', kind: 'fact',
      summary: 'F1_FOLLOWUP_OK', evidence: 'Next rev.', files: [],
      expected_revision: resolved.revision,
      expected_revision_token: resolved.revision_token,
    }, 's-f1-next')
    assert.equal(followF1.outcome, 'COMMITTED')
    await svcF1.close()

    // --- F2: Cross-session operation_id resume (Session A prepares -> crash -> Session B resumes & replays + double-crash reconcile) ---
    const svcF2A = new MemoryService({
      scanner: new SecretScanner(),
      stateDir: w.state,
      sqlite: () => new SqliteStore(w.database),
      sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
      markdown: backend === 'markdown' ? () => new MarkdownStore({ root: w.vault, stateDir: w.state, scanner: new SecretScanner() }) : null,
      onLedgerPhase: async phase => { if (phase === 'after-prepare-before-publish') throw new Error('CRASH_A_PREP') },
    })
    cleanup(t, () => svcF2A.close())
    const opArgs1 = {
      key: 'f2-cross-sess', title: 'Cross session save', kind: 'fact',
      summary: 'F2_CROSS_SESSION_BODY', evidence: 'Prepared in A.', files: [],
      operation_id: 'op-f2-replay-01',
    }
    await assert.rejects(svcF2A.save(mainScope, opArgs1, 'session-A'), /CRASH_A_PREP/)
    await svcF2A.close()

    // Session B resumes the same operation_id with a DIFFERENT sessionId.
    const svcF2B = memoryService(t, w, backend)
    const resumed = await svcF2B.save(mainScope, opArgs1, 'session-B')
    assert.equal(resumed.outcome, 'COMMITTED')
    const replayed = await svcF2B.save(mainScope, opArgs1, 'session-B')
    assert.equal(replayed.idempotent_replay, true)
    assert.equal(replayed.revision_token, resumed.revision_token, 'idempotent replay token must match resumed token byte-for-byte')
    // Follow-up update using the replayed token MUST succeed!
    const nextAfterReplay = await svcF2B.save(mainScope, {
      key: 'f2-cross-sess', title: 'After replay', kind: 'fact',
      summary: 'F2_AFTER_REPLAY_OK', evidence: 'Token valid.', files: [],
      expected_revision: replayed.revision,
      expected_revision_token: replayed.revision_token,
    }, 'session-C')
    assert.equal(nextAfterReplay.outcome, 'COMMITTED')
    await svcF2B.close()

    // F2b: Double-crash across sessions (Session A crashes after prepare, Session B faults after publish before finalize, Session C reconciles).
    const opArgs2 = {
      key: 'f2-double-crash', title: 'Double crash save', kind: 'fact',
      summary: 'F2_DOUBLE_CRASH_BODY', evidence: 'Prepared in A, published in B.', files: [],
      operation_id: 'op-f2-double-02',
    }
    const svcF2DA = new MemoryService({
      scanner: new SecretScanner(),
      stateDir: w.state,
      sqlite: () => new SqliteStore(w.database),
      sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
      markdown: backend === 'markdown' ? () => new MarkdownStore({ root: w.vault, stateDir: w.state, scanner: new SecretScanner() }) : null,
      onLedgerPhase: async phase => { if (phase === 'after-prepare-before-publish') throw new Error('CRASH_DA') },
    })
    cleanup(t, () => svcF2DA.close())
    await assert.rejects(svcF2DA.save(mainScope, opArgs2, 'session-A'), /CRASH_DA/)
    await svcF2DA.close()

    const svcF2DB = new MemoryService({
      scanner: new SecretScanner(),
      stateDir: w.state,
      sqlite: () => new SqliteStore(w.database),
      sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
      markdown: backend === 'markdown' ? () => new MarkdownStore({ root: w.vault, stateDir: w.state, scanner: new SecretScanner() }) : null,
      onLedgerPhase: async phase => { if (phase === 'after-publish-before-finalize') throw new Error('CRASH_DB') },
    })
    cleanup(t, () => svcF2DB.close())
    const pendingRes = await svcF2DB.save(mainScope, opArgs2, 'session-B')
    assert.equal(pendingRes.outcome, 'COMMITTED_PENDING')
    await svcF2DB.close()

    const svcF2DC = memoryService(t, w, backend)
    const recDouble = await svcF2DC.reconcileOperation(mainScope, 'op-f2-double-02')
    assert.equal(recDouble.outcome, 'COMMITTED')
    assert.deepEqual((await svcF2DC.ledgerStatus(mainScope)).isolated_keys, [])
    const afterDouble = await svcF2DC.save(mainScope, {
      key: 'f2-double-crash', title: 'Post double reconcile', kind: 'fact',
      summary: 'F2_POST_DOUBLE_OK', evidence: 'Reconciled cleanly.', files: [],
      expected_revision: recDouble.revision,
      expected_revision_token: recDouble.revision_token,
    }, 'session-D')
    assert.equal(afterDouble.outcome, 'COMMITTED')
    await svcF2DC.close()

    // --- F3: First-operation (storeEpoch='pre') legacy-only delete interrupted -> deleting ledger file refuses retry! ---
    const w3 = await workspace(t)
    const { mainRepo: m3, worktrees: { wt1: w3Wt1 } } = await createGitRepoWithWorktrees(w3.dir, 'f3repo', ['wt1'])
    const m3Scope = await projectScope(m3)
    const w3Wt1Scope = await projectScope(w3Wt1)
    let w3MdPath = null
    if (backend === 'sqlite') {
      seedSqliteRow(w3.database, w3Wt1, 'f3-leg-pre', { summary: 'F3_PRE_EPOCH_LEGACY_DATA', revision: 1 })
    } else {
      w3MdPath = await seedMarkdownNote(w3.vault, w3Wt1, 'f3-leg-pre', { summary: 'F3_PRE_EPOCH_LEGACY_DATA' })
    }

    const svcF3Read = memoryService(t, w3, backend)
    const preRec = (await svcF3Read.search(w3Wt1Scope, 'F3_PRE_EPOCH_LEGACY_DATA')).records[0]
    assert(preRec?.revision_token)
    assert.equal(decodeRevisionToken(preRec.revision_token).storeEpoch, 'pre')
    await svcF3Read.close()

    const svcF3Crash = new MemoryService({
      scanner: new SecretScanner(),
      stateDir: w3.state,
      sqlite: () => new SqliteStore(w3.database),
      sqliteReadOnly: () => new SqliteStore(w3.database, { readOnly: true }),
      markdown: backend === 'markdown' ? () => new MarkdownStore({ root: w3.vault, stateDir: w3.state, scanner: new SecretScanner() }) : null,
      onDeletePhase: async phase => { if (phase === 'after-hide-before-remove') throw new Error('CRASH_F3_HIDE') },
    })
    cleanup(t, () => svcF3Crash.close())
    await assert.rejects(
      svcF3Crash.forget(w3Wt1Scope, {
        key: 'f3-leg-pre',
        expected_revision: preRec.revision,
        expected_revision_token: preRec.revision_token,
        operation_id: 'del-f3-pre-01',
      }),
      /CRASH_F3_HIDE/,
    )
    const lostLedgerPath = svcF3Crash.ledgerPath(m3)
    await svcF3Crash.close()

    // Delete ONLY the ledger sqlite file (simulating lost ledger while stateDir/ledger-anchors exists).
    await rm(lostLedgerPath, { force: true })

    const svcF3Retry = memoryService(t, w3, backend)
    await assert.rejects(
      svcF3Retry.forget(w3Wt1Scope, {
        key: 'f3-leg-pre',
        expected_revision: preRec.revision,
        expected_revision_token: preRec.revision_token,
        operation_id: 'del-f3-pre-01',
      }),
      error => error.code === 'LEDGER_MISSING',
    )
    assert.equal((await svcF3Retry.ledgerStatus(m3Scope)).code, 'LEDGER_MISSING')
    const searchLost = await svcF3Retry.search(w3Wt1Scope, 'F3_PRE_EPOCH_LEGACY_DATA')
    assert.equal(searchLost.status, 'unavailable')
    assert.equal(searchLost.diagnostics.code, 'LEDGER_MISSING')
    await svcF3Retry.close()

    // Verify legacy record is 100% preserved on disk!
    if (backend === 'sqlite') {
      const db = new DatabaseSync(w3.database, { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM memories WHERE project=? AND key=?').get(w3Wt1, 'f3-leg-pre').n, 1)
      } finally { db.close() }
    } else {
      assert(await stat(w3MdPath), 'legacy Markdown file must remain intact when ledger is missing')
    }

    // Verify scripts/migrate.mjs detects the missing ledger via ledger-anchors and exits non-zero!
    const migrateScript = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))
    let migErr = null
    try {
      await execFileAsync(process.execPath, [
        migrateScript, '--state-dir', w3.state, '--database', w3.database, '--vault', w3.vault,
      ])
    } catch (error) {
      migErr = error
    }
    assert(migErr && migErr.code !== 0, 'migrate.mjs must exit non-zero when ledger is missing')
    const migOut = JSON.parse(migErr.stdout)
    assert.equal(migOut.consistency.ready, false)
    assert.equal(migOut.ledgers.missing_for_anchors, 1)
    assert(migOut.consistency.blockers.some(b => b.startsWith('ledger_missing:')))
  })
}

test('matrix 8b (dual-backend): SQLite-canonical-only record discoverable & migratable in Markdown main checkout (F4) and select_source choosing SQLite over existing Markdown (F1)', async t => {
  const w = await workspace(t)
  const { mainRepo } = await createGitRepoWithWorktrees(w.dir, 'f4dual', ['wt1'])
  const mainScope = await projectScope(mainRepo)

  // 1. Seed SQLite-only canonical record and switch repo to Markdown primary.
  seedSqliteRow(w.database, mainRepo, 'sql-only-k', { summary: 'SQLITE_CANONICAL_ONLY_BODY', revision: 1 })
  seedSqliteRow(w.database, mainRepo, 'sql-del-k', { summary: 'SQLITE_CANONICAL_DEL_BODY', revision: 1 })
  const svc = memoryService(t, w, 'markdown')

  // F4: main-checkout search MUST discover sql-only-k and return a valid revision_token!
  const foundByQuery = await svc.search(mainScope, 'SQLITE_CANONICAL_ONLY_BODY')
  assert.equal(foundByQuery.status, 'ok')
  assert.equal(foundByQuery.records[0].key, 'sql-only-k')
  assert(foundByQuery.records[0].revision_token.startsWith('rt1.'))

  const foundEmpty = await svc.search(mainScope, '')
  assert(foundEmpty.records.some(r => r.key === 'sql-only-k'))

  // Blind rev-0 save still refuses with REVISION_CONFLICT.
  await assert.rejects(
    svc.save(mainScope, { ...fact, key: 'sql-only-k', expected_revision: 0 }, 's-f4'),
    error => error.code === 'REVISION_CONFLICT',
  )

  // Tokenized migration into Markdown succeeds and masks SQLite canonical copy!
  const migrated = await svc.save(mainScope, {
    key: 'sql-only-k', title: 'Migrated from SQLite', kind: 'fact',
    summary: 'MD_MIGRATED_FROM_SQLITE', evidence: 'Cross-backend migration.', files: [],
    expected_revision: foundByQuery.records[0].revision,
    expected_revision_token: foundByQuery.records[0].revision_token,
  }, 's-f4')
  assert.equal(migrated.outcome, 'COMMITTED')
  const afterMig = await svc.search(mainScope, 'MD_MIGRATED_FROM_SQLITE')
  assert.equal(afterMig.status, 'ok')
  assert.equal(afterMig.records[0].key, 'sql-only-k')

  // Tokenized legacy delete of sql-del-k physically removes it from SQLite!
  const delRec = (await svc.search(mainScope, 'SQLITE_CANONICAL_DEL_BODY')).records[0]
  const delRes = await svc.forget(mainScope, 'sql-del-k', delRec.revision, delRec.revision_token)
  assert.equal(delRes.outcome, 'COMMITTED')
  const dbCheck = new DatabaseSync(w.database, { readOnly: true })
  try {
    assert.equal(dbCheck.prepare('SELECT count(*) AS n FROM memories WHERE project=? AND key=?').get(mainRepo, 'sql-del-k').n, 0)
  } finally { dbCheck.close() }

  // 2. F1 dual-backend: SQLite canonical + Markdown primary both exist -> select_source choosing SQLite succeeds!
  seedSqliteRow(w.database, mainRepo, 'dual-select-sql', { summary: 'SQLITE_DUAL_SOURCE_BODY', revision: 1 })
  const sqlDual = (await svc.search(mainScope, 'SQLITE_DUAL_SOURCE_BODY')).records[0]
  assert(sqlDual?.revision_token)
  await seedMarkdownNote(w.vault, mainRepo, 'dual-select-sql', { summary: 'MD_DUAL_EXISTING_PRIMARY' })

  const dualResolved = await svc.save(mainScope, {
    key: 'dual-select-sql', title: 'Dual resolved via SQLite', kind: 'fact',
    summary: 'DUAL_SQLITE_SELECTED_OVER_MD', evidence: 'Dual select_source.', files: [],
    expected_revision: sqlDual.revision,
    expected_revision_token: sqlDual.revision_token,
    conflict_resolution: 'select_source',
  }, 's-f4-dual')
  assert.equal(dualResolved.outcome, 'COMMITTED')
  assert.deepEqual((await svc.ledgerStatus(mainScope)).isolated_keys, [])
  const afterDual = await svc.search(mainScope, 'DUAL_SQLITE_SELECTED_OVER_MD')
  assert.equal(afterDual.status, 'ok')
  assert.equal(afterDual.records[0].key, 'dual-select-sql')
  await svc.close()
})

// =========================================================================
// 9. REMEDIATION REGRESSIONS (Defects #1-#3 from independent beta.3 audit)
// =========================================================================

for (const backend of BACKENDS) {
  test(`matrix 9 (${backend}): masked legacy modified/recreated by 0.6 stays searchable & migratable (D1) and repeated refreshStoreEpoch always expires tokens (D2)`, async t => {
    const w = await workspace(t)
    const { mainRepo, worktrees: { wt1 } } = await createGitRepoWithWorktrees(w.dir, 'b3audit', ['wt1'])
    const mainScope = await projectScope(mainRepo)
    const wt1Scope = await projectScope(wt1)

    // --- D1: legacy key deleted in 0.7 (creating digest-bound mask D1), then recreated with D2 != D1 -> MUST NOT deadlock! ---
    if (backend === 'sqlite') {
      seedSqliteRow(w.database, wt1, 'roundtrip-leg', { summary: 'OLD_C1_DIGEST_BODY', revision: 1 })
    } else {
      await seedMarkdownNote(w.vault, wt1, 'roundtrip-leg', { summary: 'OLD_C1_DIGEST_BODY' })
    }
    const svc1 = memoryService(t, w, backend)
    const oldFound = (await svc1.search(wt1Scope, 'OLD_C1_DIGEST_BODY')).records[0]
    assert(oldFound?.revision_token)
    const delRes = await svc1.forget(wt1Scope, 'roundtrip-leg', oldFound.revision, oldFound.revision_token)
    assert.equal(delRes.outcome, 'COMMITTED')
    await svc1.close()

    // Simulate 0.6 or external tool recreating roundtrip-leg in wt1 with brand-new content D2 != D1.
    if (backend === 'sqlite') {
      seedSqliteRow(w.database, wt1, 'roundtrip-leg', { summary: 'NEW_C2_FROM_06_RECREATED', revision: 1 })
    } else {
      await seedMarkdownNote(w.vault, wt1, 'roundtrip-leg', { summary: 'NEW_C2_FROM_06_RECREATED' })
    }

    const svc2 = memoryService(t, w, backend)
    await svc2.refreshStoreEpoch(mainScope)
    // Both targeted search AND empty search MUST surface NEW_C2_FROM_06_RECREATED (never false no-match!).
    const foundQuery = await svc2.search(wt1Scope, 'NEW_C2_FROM_06_RECREATED')
    assert.equal(foundQuery.status, 'ok')
    assert.equal(foundQuery.records[0].key, 'roundtrip-leg')
    assert(foundQuery.records[0].revision_token.startsWith('rt1.'))
    const foundEmpty = await svc2.search(wt1Scope, '')
    assert(foundEmpty.records.some(r => r.key === 'roundtrip-leg'))

    // Blind rev-0 create is still blocked, while tokenized migration succeeds cleanly!
    await assert.rejects(
      svc2.save(wt1Scope, { ...fact, key: 'roundtrip-leg', expected_revision: 0 }, 's-d1'),
      error => error.code === 'REVISION_CONFLICT',
    )
    const mig = await svc2.save(wt1Scope, {
      key: 'roundtrip-leg', title: 'Migrated C2', kind: 'fact',
      summary: 'MIGRATED_NEW_C2_OK', evidence: 'No deadlock.', files: [],
      expected_revision: foundQuery.records[0].revision,
      expected_revision_token: foundQuery.records[0].revision_token,
    }, 's-d1')
    assert.equal(mig.outcome, 'COMMITTED')
    await svc2.close()

    // --- D2: Missing ledger refuses refreshStoreEpoch; on a managed store repeated refreshStoreEpoch (API AND CLI) with ZERO writes to epoch-seed always mints a new store_epoch and expires tokens! ---
    const w2 = await workspace(t)
    const { mainRepo: m2 } = await createGitRepoWithWorktrees(w2.dir, 'b3epoch', ['wt1'])
    const m2Scope = await projectScope(m2)
    if (backend === 'sqlite') {
      seedSqliteRow(w2.database, m2, 'epoch-seed', { summary: 'EPOCH_SEED_BODY', revision: 1 })
    } else {
      await seedMarkdownNote(w2.vault, m2, 'epoch-seed', { summary: 'EPOCH_SEED_BODY' })
    }
    const svcE = memoryService(t, w2, backend)
    // Missing ledger MUST be refused and never fabricated by refreshStoreEpoch.
    await assert.rejects(svcE.refreshStoreEpoch(m2Scope), error => error.code === 'LEDGER_MISSING')
    // Establish managed store with one unrelated key (leaving epoch-seed completely untouched!).
    await svcE.save(m2Scope, { ...fact, key: 'epoch-init-other', summary: 'Initialize managed ledger only.' }, 's-init')
    const r1 = await svcE.refreshStoreEpoch(m2Scope)
    assert.equal(r1.refreshed, true)
    assert.equal(r1.epoch_number, 2)
    const tok1 = (await svcE.search(m2Scope, 'EPOCH_SEED_BODY')).records[0]
    assert(tok1?.revision_token)

    // Second refresh with ZERO intervening content writes MUST advance epoch_number (2 -> 3) and mint a distinct store_epoch!
    const r2 = await svcE.refreshStoreEpoch(m2Scope)
    assert.equal(r2.refreshed, true)
    assert.equal(r2.epoch_number, 3)
    assert.notEqual(r2.store_epoch, r1.store_epoch)
    await assert.rejects(
      svcE.save(m2Scope, {
        key: 'epoch-seed', title: 'Stale', kind: 'fact', summary: 'MUST_REJECT', evidence: 'e.', files: [],
        expected_revision: tok1.revision, expected_revision_token: tok1.revision_token,
      }, 's-stale'),
      error => error.code === 'REVISION_CONFLICT',
    )
    const tok2 = (await svcE.search(m2Scope, 'EPOCH_SEED_BODY')).records[0]
    await svcE.close()

    // Third refresh via CLI scripts/migrate.mjs --refresh-epoch (still with ZERO 0.7 writes!) MUST advance 3 -> 4 and expire tok2!
    const migrateScript = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))
    const cliArgs = [
      migrateScript, '--refresh-epoch', '--project', m2, '--backend', backend,
      '--state-dir', w2.state, '--database', w2.database,
      ...(backend === 'markdown' ? ['--vault', w2.vault] : []),
    ]
    const cliRef = JSON.parse((await execFileAsync(process.execPath, cliArgs)).stdout)
    assert.equal(cliRef.epoch_number, 4)
    assert.notEqual(cliRef.store_epoch, r2.store_epoch)
    const svcE2 = memoryService(t, w2, backend)
    await assert.rejects(
      svcE2.save(m2Scope, {
        key: 'epoch-seed', title: 'Stale CLI', kind: 'fact', summary: 'MUST_REJECT', evidence: 'e.', files: [],
        expected_revision: tok2.revision, expected_revision_token: tok2.revision_token,
      }, 's-stale-cli'),
      error => error.code === 'REVISION_CONFLICT',
    )
    await svcE2.close()
  })
}

test('matrix 9b (markdown): persistent COMMITTED_PENDING temp cleanup failure returns OPERATION_PENDING (not raw SQLITE_CONSTRAINT_UNIQUE) on follow-up save (D3)', async t => {
  const w = await workspace(t)
  const { mainRepo } = await createGitRepoWithWorktrees(w.dir, 'b3d3', ['wt1'])
  const mainScope = await projectScope(mainRepo)
  const scanner = new SecretScanner()
  let failCleanup = true
  const mdStore = new MarkdownStore({ root: w.vault, stateDir: w.state, scanner })
  const origCleanup = mdStore.cleanupTempFile.bind(mdStore)
  mdStore.cleanupTempFile = async (project, tempSlot) => {
    if (failCleanup) return { ok: false, warning: 'temp-cleanup-failed:EACCES' }
    return origCleanup(project, tempSlot)
  }
  const origPublish = mdStore.publishPreparedSave.bind(mdStore)
  mdStore.publishPreparedSave = async (...args) => {
    const res = await origPublish(...args)
    if (failCleanup) return { ...res, cleanup_warning: 'temp-cleanup-failed:EACCES' }
    return res
  }
  const svc = new MemoryService({
    scanner,
    stateDir: w.state,
    sqlite: () => new SqliteStore(w.database),
    sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
    markdown: () => mdStore,
  })
  cleanup(t, async () => { await svc.close(); scanner.close() })

  const first = await svc.save(mainScope, {
    key: 'd3-pending', title: 'D3 pending note', kind: 'fact',
    summary: 'D3_INITIAL_BODY', evidence: 'Committed with temp warning.', files: [],
    operation_id: 'op-d3-pending-01',
  }, 's-d3')
  assert.equal(first.outcome, 'COMMITTED_PENDING')
  assert.equal(first.written, true)

  // While temp cleanup STILL fails, a follow-up save on the same key must return structured OPERATION_PENDING (never raw SQLite UNIQUE error!).
  await assert.rejects(
    svc.save(mainScope, {
      key: 'd3-pending', title: 'D3 next write', kind: 'fact',
      summary: 'D3_SECOND_BODY', evidence: 'Should be blocked cleanly.', files: [],
      expected_revision: first.revision,
      expected_revision_token: first.revision_token,
    }, 's-d3-next'),
    error => error.code === 'OPERATION_PENDING' && error.outcome === 'NOT_APPLIED' && error.operation_id === 'op-d3-pending-01',
  )

  // Once temp cleanup succeeds again, reconcileOperation finalizes to COMMITTED and follow-up save succeeds!
  failCleanup = false
  const reconciled = await svc.reconcileOperation(mainScope, 'op-d3-pending-01')
  assert.equal(reconciled.outcome, 'COMMITTED')
  const second = await svc.save(mainScope, {
    key: 'd3-pending', title: 'D3 next write', kind: 'fact',
    summary: 'D3_SECOND_BODY_OK', evidence: 'After reconcile.', files: [],
    expected_revision: reconciled.revision,
    expected_revision_token: reconciled.revision_token,
  }, 's-d3-next')
  assert.equal(second.outcome, 'COMMITTED')
})

