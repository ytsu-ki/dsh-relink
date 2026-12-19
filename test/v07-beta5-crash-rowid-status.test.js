// E2 + E3 + E4 regression suite: SQLite delete crash recovery under rowid reuse,
// real orphan / inconsistent FTS fail-closed guards, missing-digest intent refusal,
// and read-only operation_id status inspection via CLI and DSH tool surface.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { workspace, memoryService, fact, isolateHome } from './helpers.js'
import { projectScope } from '../lib/core/scope.js'
import { ledgerFilePath } from '../lib/core/ledger.js'

const execFileAsync = promisify(execFile)
const libUrl = new URL('../lib/', import.meta.url).href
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

async function spawnKillOnDelete(dbPath, stateDir, project, key, rev, token, opId, phase = 'after-remove-before-finalize') {
  const script = `
    const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
    const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
    const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
    const { projectScope } = await import(${JSON.stringify(libUrl + 'core/scope.js')})
    const svc = new MemoryService({
      scanner: new SecretScanner(''),
      sqlite: () => new SqliteStore(${JSON.stringify(dbPath)}),
      sqliteReadOnly: () => new SqliteStore(${JSON.stringify(dbPath)}, { readOnly: true }),
      stateDir: ${JSON.stringify(stateDir)},
      onDeletePhase: p => { if (p === ${JSON.stringify(phase)}) process.kill(process.pid, 'SIGKILL') },
    })
    const scope = await projectScope(${JSON.stringify(project)})
    await svc.forget(scope, ${JSON.stringify(key)}, ${rev}, {
      expected_revision_token: ${JSON.stringify(token)},
      operation_id: ${JSON.stringify(opId)},
    })
  `
  return new Promise(resolvePromise => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'ignore' })
    child.on('close', (code, signal) => resolvePromise({ code, signal }))
  })
}

test('E2: SQLite delete crash after removal finalizes cleanly when another valid key reuses the freed rowid', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const scope = await projectScope(w.project)
  const svc = memoryService(t, w, 'sqlite')
  const s1 = await svc.save(scope, { ...fact, key: 'del-rowid-k1', summary: 'ROWID_K1_DELETE_ME' }, 's1')
  await svc.close()

  let origRowId
  {
    const db = new DatabaseSync(w.database, { readOnly: true })
    origRowId = db.prepare('SELECT id FROM memories WHERE project=? AND key=?').get(w.project, 'del-rowid-k1').id
    db.close()
  }

  const killed = await spawnKillOnDelete(w.database, w.state, w.project, 'del-rowid-k1', s1.revision, s1.revision_token, 'del-rowid-reuse-001')
  assert.equal(killed.signal, 'SIGKILL')

  // Verify CLI --operation-status sees PREPARED before reconciliation!
  const beforeRec = await runMigrate(['--operation-status', 'del-rowid-reuse-001', '--project', w.project, '--backend', 'sqlite', '--database', w.database, '--state-dir', w.state], { HOME: home })
  assert.equal(beforeRec.code, 0)
  assert.equal(beforeRec.json.found, true)
  assert.equal(beforeRec.json.status, 'PREPARED')

  // Insert a NEW key that reuses the exact same SQLite rowid!
  const svc2 = memoryService(t, w, 'sqlite')
  const s2 = await svc2.save(scope, { ...fact, key: 'reuser-k2', summary: 'ROWID_K2_VALID_REUSER' }, 's2')
  assert.equal(s2.outcome, 'COMMITTED')
  let newRowId
  {
    const db = new DatabaseSync(w.database, { readOnly: true })
    newRowId = db.prepare('SELECT id FROM memories WHERE project=? AND key=?').get(w.project, 'reuser-k2').id
    db.close()
  }
  assert.equal(newRowId, origRowId, 'SQLite reused the freed rowid')

  // Reconciling del-rowid-reuse-001 MUST finalize COMMITTED and leave reuser-k2 + its FTS untouched!
  const rec = await svc2.reconcileOperation(scope, 'del-rowid-reuse-001')
  assert.equal(rec.outcome, 'COMMITTED')
  assert.equal(rec.forgotten, 'del-rowid-k1')
  assert.equal(rec.reconciled, true)

  const checkK2 = await svc2.search(scope, 'ROWID_K2_VALID_REUSER')
  assert.equal(checkK2.status, 'ok')
  assert.equal(checkK2.records[0].key, 'reuser-k2')
  const checkK1 = await svc2.search(scope, 'ROWID_K1_DELETE_ME')
  assert.equal(checkK1.status, 'no-match')
  assert.deepEqual((await svc2.ledgerStatus(scope)).isolated_keys, [])
  await svc2.close()

  // Verify CLI --operation-status now reports COMMITTED!
  const afterRec = await runMigrate(['--operation-status', 'del-rowid-reuse-001', '--project', w.project, '--backend', 'sqlite', '--database', w.database, '--state-dir', w.state], { HOME: home })
  assert.equal(afterRec.code, 0)
  assert.equal(afterRec.json.found, true)
  assert.equal(afterRec.json.status, 'COMMITTED')
  assert.equal(afterRec.json.outcome, 'COMMITTED')
})

test('E2/E3: real orphan FTS, inconsistent FTS on reused rowid, and missing-digest intent all stop safely as OUTCOME_UNKNOWN', async t => {
  // 1. Real orphan FTS row (no memories row at rowid) -> OUTCOME_UNKNOWN!
  const w1 = await workspace(t)
  const scope1 = await projectScope(w1.project)
  const svc1 = memoryService(t, w1, 'sqlite')
  const s1 = await svc1.save(scope1, { ...fact, key: 'k-orphan', summary: 'ORPHAN_CASE' }, 's1')
  await svc1.close()
  let rowId1
  {
    const db = new DatabaseSync(w1.database, { readOnly: true })
    rowId1 = db.prepare('SELECT id FROM memories WHERE project=? AND key=?').get(w1.project, 'k-orphan').id
    db.close()
  }
  await spawnKillOnDelete(w1.database, w1.state, w1.project, 'k-orphan', s1.revision, s1.revision_token, 'del-orphan-fts-001')
  {
    const db = new DatabaseSync(w1.database)
    db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)').run(rowId1, 'stale orphan', 'stale orphan body')
    db.close()
  }
  const svc1b = memoryService(t, w1, 'sqlite')
  await assert.rejects(svc1b.reconcileOperation(scope1, 'del-orphan-fts-001'), err => err.code === 'OUTCOME_UNKNOWN')
  assert.equal((await svc1b.operationStatus(scope1, 'del-orphan-fts-001')).status, 'OUTCOME_UNKNOWN')
  await svc1b.close()

  // 2. Reused rowid whose FTS row is CORRUPTED/inconsistent with the new memories row -> OUTCOME_UNKNOWN and new row preserved!
  const w2 = await workspace(t)
  const scope2 = await projectScope(w2.project)
  const svc2 = memoryService(t, w2, 'sqlite')
  const s2 = await svc2.save(scope2, { ...fact, key: 'k-corrupt-fts', summary: 'CORRUPT_FTS_ORIG' }, 's1')
  await svc2.close()
  let rowId2
  {
    const db = new DatabaseSync(w2.database, { readOnly: true })
    rowId2 = db.prepare('SELECT id FROM memories WHERE project=? AND key=?').get(w2.project, 'k-corrupt-fts').id
    db.close()
  }
  await spawnKillOnDelete(w2.database, w2.state, w2.project, 'k-corrupt-fts', s2.revision, s2.revision_token, 'del-bad-fts-001')
  const svc2b = memoryService(t, w2, 'sqlite')
  await svc2b.save(scope2, { ...fact, key: 'k-other-intact', summary: 'OTHER_ROW_MUST_STAY' }, 's2')
  // Corrupt the FTS row for rowId2 so it does NOT match k-other-intact!
  {
    const db = new DatabaseSync(w2.database)
    db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(rowId2)
    db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)').run(rowId2, 'corrupt old tokens', 'corrupt mismatch')
    db.close()
  }
  await assert.rejects(svc2b.reconcileOperation(scope2, 'del-bad-fts-001'), err => err.code === 'OUTCOME_UNKNOWN')
  {
    const db = new DatabaseSync(w2.database, { readOnly: true })
    const row = db.prepare('SELECT key FROM memories WHERE id=?').get(rowId2)
    assert.equal(row?.key, 'k-other-intact', 'reconciliation must never delete another key')
    db.close()
  }
  await svc2b.close()

  // 3. Old/malformed PREPARED intent lacking expected content digest -> MUST NOT guess -> OUTCOME_UNKNOWN!
  const w3 = await workspace(t)
  const scope3 = await projectScope(w3.project)
  const svc3 = memoryService(t, w3, 'sqlite')
  await svc3.save(scope3, { ...fact, key: 'seed-ledger', summary: 'Seed ledger.' }, 's1')
  await svc3.close()
  const lp3 = ledgerFilePath(w3.state, w3.project)
  {
    const ldb = new DatabaseSync(lp3)
    const now = Date.now()
    ldb.prepare(`
      INSERT INTO operations(op_id, key, op_type, status, request_digest, source_is_legacy, target_backend, target_content_digest, created_at, updated_at)
      VALUES('op-missing-digest-01', 'no-digest-k', 'create', 'PREPARED', 'deadbeef', 0, 'sqlite', NULL, ?, ?)
    `).run(now, now)
    ldb.close()
  }
  const svc3b = memoryService(t, w3, 'sqlite')
  await assert.rejects(svc3b.reconcileOperation(scope3, 'op-missing-digest-01'), err => err.code === 'OUTCOME_UNKNOWN')
  const st3 = await svc3b.operationStatus(scope3, 'op-missing-digest-01')
  assert.equal(st3.status, 'OUTCOME_UNKNOWN')
  assert.equal(st3.error_code, 'MISSING_EXPECTED_DIGEST')
  await svc3b.close()
})

test('E4: CLI --operation-status and project_memory_status tool inspect operation receipts cleanly and fail closed on state mismatch', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const scope = await projectScope(w.project)
  const svc = memoryService(t, w, 'sqlite')
  const saved = await svc.save(scope, { ...fact, key: 'op-stat-k', summary: 'Status queryable.', operation_id: 'op-queryable-001' }, 's1')
  assert.equal(saved.outcome, 'COMMITTED')
  await svc.close()

  const found = await runMigrate(['--operation-status', 'op-queryable-001', '--project', w.project, '--backend', 'sqlite', '--database', w.database, '--state-dir', w.state], { HOME: home })
  assert.equal(found.code, 0)
  assert.equal(found.json.found, true)
  assert.equal(found.json.operation_id, 'op-queryable-001')
  assert.equal(found.json.status, 'COMMITTED')
  assert.equal(found.json.key, 'op-stat-k')

  const absent = await runMigrate(['--operation-status', 'op-not-found-999', '--project', w.project, '--backend', 'sqlite', '--database', w.database, '--state-dir', w.state], { HOME: home })
  assert.equal(absent.code, 0)
  assert.equal(absent.json.found, false)

  // Missing stateDir for managed DB fails closed with exit 1!
  const mismatch = await runMigrate(['--operation-status', 'op-queryable-001', '--project', w.project, '--backend', 'sqlite', '--database', w.database, '--state-dir', join(w.dir, 'missing-state')], { HOME: home })
  assert.equal(mismatch.code, 1)
  assert.equal(mismatch.json.ok, false)
  assert.equal(mismatch.json.code, 'STATE_REQUIRED')

  // Verify project_memory_status tool schema accepts optional operation_id in Cordis plugin!
  const { apply } = await import('../lib/memory-team.js')
  const registeredTools = new Map()
  const disposers = []
  const fakeCtx = {
    logger: { warn() {}, info() {}, debug() {} },
    sessionProjections: { register: async () => ({ stateOf: () => ({}) }) },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on: () => {},
    get: () => null,
    inject: (deps, fn) => {
      if (deps.includes('tools')) fn({ tools: { register: def => registeredTools.set(def.name, def) } })
    },
  }
  try {
    await apply(fakeCtx, {
      database: w.database,
      basicMemoryConfig: w.state,
      knowledgeRoot: '',
      knowledgeProject: '',
      betterleaksCommand: '',
      projectRoot: '',
    })
    const statusTool = registeredTools.get('project_memory_status')
    assert(statusTool)
    const fakeExec = {
      agent: { id: 'agent-1', session: { header: { id: 's1', cwd: w.project, origin: 'user', delegationDepth: 0 } } },
      signal: new AbortController().signal,
    }
    const toolRes = await statusTool.execute({ operation_id: 'op-queryable-001' }, fakeExec)
    assert.equal(toolRes.operation?.found, true)
    assert.equal(toolRes.operation?.operation_id, 'op-queryable-001')
    assert.equal(toolRes.operation?.status, 'COMMITTED')
    const emptyRes = await statusTool.execute({}, fakeExec)
    assert.equal(emptyRes.operation, undefined)
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
  }
  await mkdir(join(w.dir, 'noop'), { recursive: true })
  await writeFile(join(w.dir, 'noop', 'ok'), '1')
})
