// P2 regression suite: transactional explicit epoch refresh, idempotent --operation-id replay,
// parallel race serialization, pre/post-commit SIGKILL recovery, real token invalidation, and
// missing-ledger / mismatch / pending-operation refusals.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspace, memoryService, fact, isolateHome } from './helpers.js'
import { MemoryService } from '../lib/core/service.js'
import { SqliteStore } from '../lib/stores/sqlite-store.js'
import { SecretScanner } from '../lib/core/secrets.js'
import { projectScope } from '../lib/core/scope.js'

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

for (const backend of ['sqlite', 'markdown']) {
  test(`P2 (${backend}): consecutive refreshes without writes, idempotent replay, conflict rejection, and real token expiry`, async t => {
    const home = await isolateHome(t)
    const w = await workspace(t)
    const scope = await projectScope(w.project)
    const baseArgs = ['--project', w.project, '--backend', backend, '--state-dir', w.state, '--database', w.database, ...(backend === 'markdown' ? ['--vault', w.vault] : [])]

    // 1. Missing ledger MUST be refused and NEVER fabricated by --refresh-epoch!
    const missingRef = await runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home })
    assert.equal(missingRef.code, 1)
    assert.equal(missingRef.json.refreshed, false)
    assert.equal(missingRef.json.code, 'LEDGER_MISSING')
    assert.equal(await stat(join(w.state, 'ledger')).then(() => true, () => false), false)

    // 2. Establish managed store with one record (content remains untouched across refreshes).
    const svc = memoryService(t, w, backend)
    const saved = await svc.save(scope, { ...fact, key: 'ep-target', summary: 'UNCHANGED_CONTENT', operation_id: 'op-save-seed-001' }, 's1')
    const tok0 = saved.revision_token

    // 3. First explicit refresh WITHOUT --operation-id -> 1 -> 2, refreshed: true!
    const r1 = await runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home })
    assert.equal(r1.code, 0)
    assert.equal(r1.json.refreshed, true)
    assert.equal(r1.json.idempotent_replay, false)
    assert.equal(r1.json.previous_epoch_number, 1)
    assert.equal(r1.json.epoch_number, 2)
    assert.notEqual(r1.json.store_epoch, r1.json.previous_store_epoch)

    // tok0 MUST now fail on BOTH save and forget!
    await assert.rejects(
      svc.save(scope, { ...fact, key: 'ep-target', summary: 'STALE0', expected_revision: saved.revision, expected_revision_token: tok0 }, 's1'),
      err => err.code === 'REVISION_CONFLICT',
    )
    await assert.rejects(
      svc.forget(scope, 'ep-target', saved.revision, tok0),
      err => err.code === 'REVISION_CONFLICT',
    )

    const tok1 = (await svc.search(scope, 'ep-target')).records[0].revision_token

    // 4. Second explicit refresh WITH --operation-id (still ZERO content writes) -> 2 -> 3, refreshed: true!
    const opId = 'ep-refresh-id-001'
    const r2a = await runMigrate(['--refresh-epoch', '--operation-id', opId, ...baseArgs], { HOME: home })
    assert.equal(r2a.code, 0)
    assert.equal(r2a.json.refreshed, true)
    assert.equal(r2a.json.idempotent_replay, false)
    assert.equal(r2a.json.previous_epoch_number, 2)
    assert.equal(r2a.json.epoch_number, 3)
    assert.notEqual(r2a.json.store_epoch, r1.json.store_epoch)

    // Replay with the SAME --operation-id -> refreshed: false, idempotent_replay: true, epoch stays 3!
    const r2b = await runMigrate(['--refresh-epoch', '--operation-id', opId, ...baseArgs], { HOME: home })
    assert.equal(r2b.code, 0)
    assert.equal(r2b.json.refreshed, false)
    assert.equal(r2b.json.idempotent_replay, true)
    assert.match(r2b.json.status_message, /Previously committed/i)
    assert.equal(r2b.json.receipt_store_epoch, r2a.json.store_epoch)
    assert.equal(r2b.json.receipt_epoch_number, 3)
    assert.equal(r2b.json.current_store_epoch, r2a.json.store_epoch)
    assert.equal(r2b.json.current_epoch_number, 3)

    // tok1 MUST fail; fresh tok2 MUST succeed!
    await assert.rejects(
      svc.save(scope, { ...fact, key: 'ep-target', summary: 'STALE1', expected_revision: saved.revision, expected_revision_token: tok1 }, 's1'),
      err => err.code === 'REVISION_CONFLICT',
    )
    const tok2 = (await svc.search(scope, 'ep-target')).records[0].revision_token

    // 5. Third independent refresh WITHOUT --operation-id -> 3 -> 4; replaying opId still distinguishes receipt (3) vs current (4)!
    const r3 = await runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home })
    assert.equal(r3.code, 0)
    assert.equal(r3.json.refreshed, true)
    assert.equal(r3.json.epoch_number, 4)

    const r2c = await runMigrate(['--refresh-epoch', '--operation-id', opId, ...baseArgs], { HOME: home })
    assert.equal(r2c.code, 0)
    assert.equal(r2c.json.refreshed, false)
    assert.equal(r2c.json.receipt_epoch_number, 3)
    assert.equal(r2c.json.receipt_store_epoch, r2a.json.store_epoch)
    assert.equal(r2c.json.current_epoch_number, 4)
    assert.equal(r2c.json.current_store_epoch, r3.json.store_epoch)

    // tok2 (epoch 3) now fails too; tok3 (epoch 4) succeeds!
    await assert.rejects(
      svc.save(scope, { ...fact, key: 'ep-target', summary: 'STALE2', expected_revision: saved.revision, expected_revision_token: tok2 }, 's1'),
      err => err.code === 'REVISION_CONFLICT',
    )
    const tok3 = (await svc.search(scope, 'ep-target')).records[0].revision_token
    const upd = await svc.save(scope, { ...fact, key: 'ep-target', summary: 'UPDATED_EPOCH_4', expected_revision: saved.revision, expected_revision_token: tok3 }, 's1')
    assert.equal(upd.outcome, 'COMMITTED')

    // 6. Reusing save's operation_id for --refresh-epoch -> OPERATION_CONFLICT!
    const conflictOp = await runMigrate(['--refresh-epoch', '--operation-id', 'op-save-seed-001', ...baseArgs], { HOME: home })
    assert.equal(conflictOp.code, 1)
    assert.equal(conflictOp.json.code, 'OPERATION_CONFLICT')

    // 7. Reusing refresh opId with mismatched store path -> STATE_IDENTITY_MISMATCH!
    const copiedStore = backend === 'sqlite' ? join(w.dir, 'copied', 'mem.sqlite') : join(w.dir, 'copied-vault')
    await mkdir(dirname(copiedStore), { recursive: true })
    await cp(backend === 'sqlite' ? w.database : w.vault, copiedStore, { recursive: true })
    const mismatchRef = await runMigrate([
      '--refresh-epoch', '--operation-id', opId, '--project', w.project, '--backend', backend, '--state-dir', w.state,
      '--database', backend === 'sqlite' ? copiedStore : w.database,
      ...(backend === 'markdown' ? ['--vault', copiedStore] : []),
    ], { HOME: home })
    assert.equal(mismatchRef.code, 1)
    assert.equal(mismatchRef.json.code, 'STATE_IDENTITY_MISMATCH')

    await svc.close()
  })
}

test('P2: parallel refreshes (same ID vs no ID), SIGKILL before/after commit, and pending-operation refusal', async t => {
  const home = await isolateHome(t)
  const w = await workspace(t)
  const scope = await projectScope(w.project)
  const baseArgs = ['--project', w.project, '--backend', 'sqlite', '--state-dir', w.state, '--database', w.database]

  const svc = memoryService(t, w, 'sqlite')
  await svc.save(scope, { ...fact, key: 'par-ep-k', summary: 'Seed.' }, 's1')
  await svc.close()

  // 1. Two parallel CLI calls with SAME --operation-id -> strictly 1 refreshed, 1 replay, epoch 1 -> 2!
  const parSame = await Promise.all([
    runMigrate(['--refresh-epoch', '--operation-id', 'par-same-id-001', ...baseArgs], { HOME: home }),
    runMigrate(['--refresh-epoch', '--operation-id', 'par-same-id-001', ...baseArgs], { HOME: home }),
  ])
  assert.equal(parSame.every(r => r.code === 0), true, JSON.stringify(parSame))
  assert.equal(parSame.filter(r => r.json.refreshed === true).length, 1)
  assert.equal(parSame.filter(r => r.json.refreshed === false && r.json.idempotent_replay === true).length, 1)
  assert.equal(parSame[0].json.store_epoch, parSame[1].json.store_epoch)
  assert.equal(parSame[0].json.epoch_number, 2)

  // 2. Two parallel CLI calls WITHOUT --operation-id -> BOTH refreshed, epoch 2 -> 4!
  const parDiff = await Promise.all([
    runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home }),
    runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home }),
  ])
  assert.equal(parDiff.every(r => r.code === 0 && r.json.refreshed === true), true)
  assert.deepEqual(parDiff.map(r => r.json.epoch_number).sort((a, b) => a - b), [3, 4])

  // 3. SIGKILL before commit vs after commit with same operation_id!
  const spawnKillRefresh = (phase, opId) => new Promise(resolvePromise => {
    const script = `
      const { MemoryService } = await import(${JSON.stringify(libUrl + 'core/service.js')})
      const { SqliteStore } = await import(${JSON.stringify(libUrl + 'stores/sqlite-store.js')})
      const { SecretScanner } = await import(${JSON.stringify(libUrl + 'core/secrets.js')})
      const { projectScope } = await import(${JSON.stringify(libUrl + 'core/scope.js')})
      const svc = new MemoryService({
        scanner: new SecretScanner(''),
        sqlite: () => new SqliteStore(${JSON.stringify(w.database)}),
        sqliteReadOnly: () => new SqliteStore(${JSON.stringify(w.database)}, { readOnly: true }),
        stateDir: ${JSON.stringify(w.state)},
        onLedgerPhase: p => { if (p === ${JSON.stringify(phase)}) process.kill(process.pid, 'SIGKILL') },
      })
      const sc = await projectScope(${JSON.stringify(w.project)})
      await svc.refreshStoreEpoch(sc, { operation_id: ${JSON.stringify(opId)} })
    `
    const c = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'ignore' })
    c.on('close', (code, signal) => resolvePromise({ code, signal }))
  })

  // Kill BEFORE commit -> epoch stays 4 -> retry executes ONCE -> epoch 5 (refreshed: true)!
  const kBefore = await spawnKillRefresh('before-epoch-commit', 'kill-before-ep-01')
  assert.equal(kBefore.signal, 'SIGKILL')
  const retryBefore = await runMigrate(['--refresh-epoch', '--operation-id', 'kill-before-ep-01', ...baseArgs], { HOME: home })
  assert.equal(retryBefore.code, 0)
  assert.equal(retryBefore.json.refreshed, true)
  assert.equal(retryBefore.json.epoch_number, 5)

  // Kill AFTER commit (before receipt delivered) -> epoch already 6 -> retry replays receipt (refreshed: false, stays 6)!
  const kAfter = await spawnKillRefresh('after-epoch-commit', 'kill-after-ep-01')
  assert.equal(kAfter.signal, 'SIGKILL')
  const retryAfter = await runMigrate(['--refresh-epoch', '--operation-id', 'kill-after-ep-01', ...baseArgs], { HOME: home })
  assert.equal(retryAfter.code, 0)
  assert.equal(retryAfter.json.refreshed, false)
  assert.equal(retryAfter.json.idempotent_replay, true)
  assert.equal(retryAfter.json.epoch_number, 6)
  assert.equal(retryAfter.json.current_epoch_number, 6)

  // 4. Pending operation blocks --refresh-epoch without changing epoch!
  const pendSvc = new MemoryService({
    scanner: new SecretScanner(''),
    sqlite: () => new SqliteStore(w.database),
    sqliteReadOnly: () => new SqliteStore(w.database, { readOnly: true }),
    stateDir: w.state,
    onLedgerPhase: p => { if (p === 'after-prepare-before-publish') throw new Error('stop-pending') },
  })
  await assert.rejects(pendSvc.save(scope, { ...fact, key: 'pend-ep-block', operation_id: 'op-pend-ep-001' }, 's'), /stop-pending/)
  const refPend = await runMigrate(['--refresh-epoch', ...baseArgs], { HOME: home })
  assert.equal(refPend.code, 1)
  assert.equal(refPend.json.code, 'OPERATION_PENDING')
  assert.equal((await pendSvc.ledgerStatus(scope)).epoch_number, 6)
  await pendSvc.close()
})
