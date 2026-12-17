// Dedicated verification for v0.7.0 review constraints:
// 1. Storage-layer true read-only (zero disk writes for missing DB, existing DB and Vault)
// 2. Shared worktree identity vs independent checkout evidence fingerprinting + original turn binding
// 3. Same-basename repository isolation + remote SSH host fail-closed
// 4. Turn-stopping steered continuation archived at turn/end + legacy journal dedupe on replay
// 5. Default-off capture + exclusion of legacy unverified journals from auto-recall
// 6. Native AND PTC root compatibility
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as plugin from '../lib/memory-team.js'
import { RECALL_SOURCE } from '../lib/dsh/recall.js'
import { projectScope } from '../lib/core/scope.js'
import { encodeNote, decodeNote, scopeOf } from '../lib/stores/note.js'
import { SqliteStore } from '../lib/stores/sqlite-store.js'
import { MarkdownStore } from '../lib/stores/markdown-store.js'
import { SecretScanner } from '../lib/core/secrets.js'
import { BACKENDS, workspace, memoryService, isolateHome, crashCanary, cleanup, removeTree, callTool, eventually, fact } from './helpers.js'

const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex')

async function createLinkedWorktree(baseDir, mainRepo, name) {
  const wtAdmin = join(mainRepo, '.git', 'worktrees', name)
  const wtDir = join(baseDir, name)
  await mkdir(wtAdmin, { recursive: true })
  await writeFile(join(wtAdmin, 'commondir'), '../..\n')
  await mkdir(wtDir, { recursive: true })
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtAdmin}\n`)
  return wtDir
}

test('constraint 1: readOnly mode creates zero files or dirs in SQLite and Markdown stores and blocks all write paths', async t => {
  await isolateHome(t); crashCanary(t)
  const w = await workspace(t)
  const missingDbDir = join(w.dir, 'nonexistent-db-dir')
  const missingDb = join(missingDbDir, 'memory.sqlite')
  const roState = join(w.dir, 'nonexistent-state-dir')

  // 1a. Missing SQLite DB: opening & searching in readOnly mode creates neither dir nor file.
  const roSqlite = memoryService(t, { ...w, database: missingDb }, 'sqlite', { readOnly: true, captureTaskRecords: true })
  const miss = await roSqlite.search(w.project, 'anything')
  assert.equal(miss.status, 'no-match')
  assert.equal(miss.diagnostics.read_only, true)
  assert.equal(miss.diagnostics.database_exists, false)
  await assert.rejects(stat(missingDbDir), { code: 'ENOENT' }, 'readOnly must not create database directory')
  await assert.rejects(stat(missingDb), { code: 'ENOENT' }, 'readOnly must not create database file')
  await assert.rejects(roSqlite.save(w.project, fact, 's'), error => error.code === 'READ_ONLY')
  await assert.rejects(roSqlite.forget(w.project, 'k', 1), error => error.code === 'READ_ONLY')
  await assert.rejects(roSqlite.storeFor(w.project).save(w.project, fact, [], 's'), error => error.code === 'READ_ONLY')
  await roSqlite.close()

  // 1b. Existing SQLite DB: readOnly reads records without altering bytes.
  const rwSqlite = memoryService(t, w, 'sqlite')
  await rwSqlite.save(w.project, fact, 's')
  await rwSqlite.close()
  const dbHash = await sha(w.database)
  const roExisting = new SqliteStore(w.database, { readOnly: true })
  cleanup(t, () => roExisting.close())
  assert.equal((await roExisting.recent(w.project, 10)).docs.length, 1)
  await assert.rejects(roExisting.save(w.project, fact, [], 's'), error => error.code === 'READ_ONLY')
  roExisting.close()
  assert.equal(await sha(w.database), dbHash, 'readOnly SQLite never mutates existing database bytes')

  // 1c. Markdown Vault: readOnly uses in-memory catalog and writes zero state/catalog/lock/journal files.
  const factsDir = join(w.vault, 'projects', scopeOf(w.project), 'facts')
  await mkdir(factsDir, { recursive: true })
  const notePath = join(factsDir, 'ro-note.md')
  await writeFile(notePath, encodeNote({ title: 'Readonly kestrel', dsh_key: 'ro-note', dsh_project: w.project, dsh_kind: 'fact', dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [] }, 'Readonly kestrel evidence.'))
  const noteHash = await sha(notePath)

  const scanner = new SecretScanner()
  const roMdStore = new MarkdownStore({ root: w.vault, stateDir: roState, scanner, catalog: 'disk', readOnly: true })
  const roMd = memoryService(t, { ...w, state: roState }, 'markdown', { scanner, readOnly: true, captureTaskRecords: true })
  cleanup(t, () => roMdStore.close())
  const found = await roMd.search(w.project, 'kestrel')
  assert.equal(found.status, 'ok'); assert.equal(found.records[0].key, 'ro-note')
  await assert.rejects(stat(roState), { code: 'ENOENT' }, 'readOnly Markdown must not create stateDir or recall-index')
  assert.equal(await sha(notePath), noteHash)
  await assert.rejects(roMd.save(w.project, fact, 's'), error => error.code === 'READ_ONLY')
  await assert.rejects(roMd.recordTurn(w.project, { prompt: 'x', reply: 'y', status: 'completed', tools: [], sessionId: 's', turn: 1, endSeq: 3, time: Date.now() }), error => error.code === 'READ_ONLY')
  await assert.rejects(roMdStore.writeJournal(w.project, { prompt: 'x', reply: 'y', status: 'completed', tools: [], sessionId: 's', turn: 1, endSeq: 3, time: Date.now() }), error => error.code === 'READ_ONLY')
  await assert.rejects(stat(roState), { code: 'ENOENT' }, 'failed readOnly writes still leave zero files')

  // 1d. Through the live DSH plugin with readOnly: true + captureTaskRecords: true: write tools hidden & turn/end writes nothing.
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  class Adapter extends LlmAdapter {
    async *stream() { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  await ctx.plugin(plugin, { database: missingDb, knowledgeRoot: w.vault, basicMemoryConfig: roState, readOnly: true, captureTaskRecords: true, betterleaksCommand: '', projectRoot: '' })
  assert.equal(ctx.tools.get('project_memory_save'), undefined)
  assert.equal(ctx.tools.get('project_memory_forget'), undefined)
  assert(ctx.tools.get('project_memory_search'))
  const agent = await harness.create('ro-agent', { provider: 'test', model: 'test' }, { cwd: w.project })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check readonly kestrel' }] }))
  await agent.whenIdle()
  await assert.rejects(stat(roState), { code: 'ENOENT' })
  await assert.rejects(stat(join(w.vault, 'projects', scopeOf(w.project), 'journal')), { code: 'ENOENT' })
})

for (const backend of BACKENDS) {
  test(`constraint 2 (${backend}): linked worktrees share project memory while fingerprinting evidence against their own checkout`, async t => {
    const w = await workspace(t)
    const wt = await createLinkedWorktree(w.dir, w.project, 'wt-branch')
    await mkdir(join(w.project, 'src'), { recursive: true })
    await mkdir(join(wt, 'src'), { recursive: true })
    await writeFile(join(w.project, 'src', 'app.js'), 'branch-main-v1')
    await writeFile(join(wt, 'src', 'app.js'), 'branch-feat-v2')

    const mainScope = await projectScope(join(w.project, 'src'))
    const wtScope = await projectScope(join(wt, 'src'))
    assert.equal(wtScope.project, mainScope.project, 'shared memory identity is the canonical main repo')
    assert.equal(wtScope.checkoutDir, wt, 'evidence directory is the worktree root')
    assert.equal(mainScope.checkoutDir, w.project)

    const service = memoryService(t, w, backend)
    // Save in worktree with evidence src/app.js (content = branch-feat-v2).
    const saved = await service.save(wtScope, {
      key: 'branch-rule', title: 'Branch feature invariant', kind: 'fact',
      summary: 'Feature branch validates payload checksums.', evidence: 'Verified in worktree checkout.', files: ['src/app.js'],
    }, 'wt-session')
    assert.equal(saved.files[0].path, join('src', 'app.js'))

    // Fresh in worktree where src/app.js matches branch-feat-v2.
    const inWt = await service.search(wtScope, 'branch-rule')
    assert.equal(inWt.status, 'ok'); assert.equal(inWt.records.length, 1); assert.equal(inWt.records[0].stale, null)

    // In main repo where src/app.js is branch-main-v1: NOT falsely recalled as fresh!
    const inMain = await service.search(mainScope, 'branch-rule')
    assert.equal(inMain.records.length, 0, 'different file content on main branch must not auto-recall as fresh')
    const inMainStale = await service.search(mainScope, 'branch-rule', { includeStale: true })
    assert.equal(inMainStale.records.length, 1)
    assert.equal(inMainStale.records[0].stale, 'files-changed')

    // Once main updates to the same content, it becomes fresh in main too.
    await writeFile(join(w.project, 'src', 'app.js'), 'branch-feat-v2')
    assert.equal((await service.search(mainScope, 'branch-rule')).records.length, 1)
  })

  test(`same-basename repos stay completely isolated (${backend})`, async t => {
    const w = await workspace(t)
    const repoA = join(w.dir, 'client-a', 'api'), repoB = join(w.dir, 'client-b', 'api')
    await mkdir(join(repoA, '.git'), { recursive: true })
    await mkdir(join(repoB, '.git'), { recursive: true })
    const scopeA = await projectScope(repoA), scopeB = await projectScope(repoB)
    const service = memoryService(t, w, backend)
    await service.save(scopeA, { ...fact, key: 'api-rule', title: 'Client A api rule', summary: 'ONLY_FOR_CLIENT_A' }, 'sA')
    assert.equal((await service.search(scopeA, 'api-rule')).records.length, 1)
    assert.deepEqual((await service.search(scopeB, 'api-rule')).records, [], 'same-basename repo B must see zero records from repo A')
  })
}

test('remote SSH execution host fails closed for search, save, recall and journal even if an identical local path exists', async t => {
  await isolateHome(t); crashCanary(t)
  const w = await workspace(t)
  const service = memoryService(t, w, 'sqlite')
  await service.save(w.project, { ...fact, key: 'local-only', title: 'Local secret fact', summary: 'LOCAL_SHOULD_NOT_LEAK_TO_SSH' }, 'local')
  await service.close()

  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  const received = []
  class Adapter extends LlmAdapter {
    async *stream(options) { received.push(options); yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  await ctx.plugin(plugin, { database: w.database, knowledgeRoot: '', betterleaksCommand: '', projectRoot: '', captureTaskRecords: true })
  const agent = await harness.create('ssh-session', { provider: 'test', model: 'test' }, { cwd: w.project })
  // Simulate DSH switching this session onto a remote SSH execution host with the SAME path string!
  agent.session.append('workspace-root/change', { cwd: w.project, host: { id: 'ssh:prod-box', cwd: w.project } })

  const search = await callTool(ctx, agent, 'project_memory_search', { query: 'local-only' })
  assert.equal(search.isError, false)
  assert.equal(search.value.status, 'unavailable')
  assert.equal(search.value.diagnostics.code, 'REMOTE_HOST_UNSUPPORTED')
  assert.deepEqual(search.value.records, [])

  const save = await callTool(ctx, agent, 'project_memory_save', { ...fact, key: 'remote-write' })
  assert.equal(save.isError, true)
  assert.match(JSON.stringify(save.content), /remote execution host/i)

  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What is local-only?' }] }))
  await agent.whenIdle()
  const recalled = received[0].messages.find(m => m.source?.kind === RECALL_SOURCE)
  assert(recalled, 'remote host outage reports unavailable instead of silently leaking or pretending empty')
  assert.match(recalled.content[0].text, /REMOTE_HOST_UNSUPPORTED/)
  assert(!recalled.content[0].text.includes('LOCAL_SHOULD_NOT_LEAK_TO_SSH'))
})

test('constraint 3: agent/turn-stopping steered correction is captured at turn/end, legacy journals deduplicate on replay, and default recall excludes unverified history', { timeout: 15000 }, async t => {
  await isolateHome(t); crashCanary(t)
  const w = await workspace(t)
  const journalDir = join(w.vault, 'projects', scopeOf(w.project), 'journal')
  await mkdir(journalDir, { recursive: true })
  // Pre-existing 0.6.x unverified journal on disk.
  const oldSessionId = 'steered-session'
  const legacyHash = createHash('sha256').update(oldSessionId).digest('hex').slice(0, 16)
  const legacyJournal = join(journalDir, `${legacyHash}-1.md`)
  await writeFile(legacyJournal, encodeNote({
    title: 'Legacy unverified turn', type: 'note', tags: ['dsh', 'task-record', 'completed'],
    dsh_project: w.project, dsh_status: 'completed', dsh_updated_at: Date.now(), dsh_source_session: oldSessionId,
  }, '# Legacy unverified turn\n\nTask status: completed. This task record has not been independently verified.\n\n## Request\nLegacy wombat alpha query\n\n## Final reply\nLEGACY_UNVERIFIED_SHOULD_NOT_AUTORECALL\n\n## Execution evidence\nTool calls: 0; tools: none. Source session: steered-session; turn: 1; end event: 99.'))

  // 1. With default config (captureTaskRecords: false, recallTaskRecords: false), legacy journal is NOT auto-recalled.
  const ctxDefault = new Context()
  cleanup(t, () => ctxDefault.fiber.dispose())
  await mountAgentLoopTestDependencies(ctxDefault, { workingDirectory: true })
  const harnessDefault = await mountAgentLoopTestHarness(ctxDefault)
  const defaultReqs = []
  class SimpleAdapter extends LlmAdapter {
    async *stream(options) { defaultReqs.push(options); yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  ctxDefault.llm.registerAdapter(['test'], new SimpleAdapter())
  await ctxDefault.plugin(plugin, { database: w.database, knowledgeRoot: w.vault, basicMemoryConfig: w.state, betterleaksCommand: '', projectRoot: '' })
  const a1 = await harnessDefault.create('default-recall', { provider: 'test', model: 'test' }, { cwd: w.project })
  a1.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Legacy wombat alpha query' }] }))
  await a1.whenIdle()
  assert(!JSON.stringify(defaultReqs[0].messages).includes('LEGACY_UNVERIFIED_SHOULD_NOT_AUTORECALL'), 'default automatic recall excludes unverified legacy journals')
  assert.equal((await readdir(journalDir)).length, 1, 'default captureTaskRecords=false writes no new journals')
  await ctxDefault.fiber.dispose()

  // 2. With captureTaskRecords: true, an agent/turn-stopping listener steers one final correction step;
  //    turn/end archives the COMPLETE corrected reply once, and replaying the session is 100% idempotent.
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  let step = 0
  class SteeredAdapter extends LlmAdapter {
    async *stream() {
      step++
      const text = step === 1 ? 'INITIAL_INCOMPLETE_REPLY' : 'FINAL_CORRECTED_REPLY_AFTER_STEER'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['test'], new SteeredAdapter())
  let steered = false
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (!steered) {
      steered = true
      agent.steer(createUserMessage({ source: { kind: 'test-steer' }, content: [{ type: 'text', text: 'Fix your answer before finishing' }] }))
    }
  })
  const fiber = ctx.plugin(plugin, { database: w.database, knowledgeRoot: w.vault, basicMemoryConfig: w.state, betterleaksCommand: '', projectRoot: '', captureTaskRecords: true })
  await fiber
  const agent = await harness.create('live-steered', { provider: 'test', model: 'test' }, { cwd: w.project })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Explain the steered turn archival' }] }))
  await agent.whenIdle()
  assert.equal(step, 2, 'agent/turn-stopping steered a second step before turn/end')

  const liveHash = createHash('sha256').update('live-steered').digest('hex').slice(0, 16)
  let captured = null
  await eventually(async () => {
    const files = (await readdir(journalDir)).filter(name => name.startsWith(`${liveHash}-`))
    if (files.length === 1) { captured = files[0]; return true }
    return false
  }, 'steered turn journal not written at turn/end')
  const parsed = decodeNote(await readFile(join(journalDir, captured), 'utf8'))
  assert.match(parsed.body, /FINAL_CORRECTED_REPLY_AFTER_STEER/, 'turn/end archived the post-steer corrected reply')
  assert(!parsed.body.includes('INITIAL_INCOMPLETE_REPLY'))

  // Replaying both the live session and the legacy session creates ZERO duplicates!
  const svc = memoryService(t, w, 'markdown', { captureTaskRecords: true })
  const dupLegacy = await svc.recordTurn(w.project, { prompt: 'Legacy wombat alpha query', reply: 'x', status: 'completed', tools: [], sessionId: oldSessionId, turn: 1, endSeq: 99, time: Date.now() })
  assert.equal(dupLegacy.created, false); assert.equal(dupLegacy.duplicate, 'legacy-turn')
  const dupLive = await svc.recordTurn(w.project, { prompt: 'Explain the steered turn archival', reply: 'x', status: 'completed', tools: [], sessionId: 'live-steered', turn: parsed.meta.dsh_turn, endSeq: parsed.meta.dsh_end_seq, time: Date.now() })
  assert.equal(dupLive.created, false); assert.equal(dupLive.duplicate, 'end-seq')
  const replayResults = await plugin.replaySessionTurns(agent.session, svc)
  assert.equal(replayResults.length, 1)
  assert.equal(replayResults[0].created, false)
  assert.equal((await readdir(journalDir)).length, 2, 'exact count: 1 legacy + 1 live, zero duplicates')

  // Legacy <prefix>-3.md (turn 3) must NOT collide with a distinct turn whose endSeq happens to be 3.
  const collisionSession = 'legacy-turn-number-collision'
  const collisionHash = createHash('sha256').update(collisionSession).digest('hex').slice(0, 16)
  await writeFile(join(journalDir, `${collisionHash}-3.md`), encodeNote({
    title: 'Legacy turn three', type: 'note', tags: ['dsh', 'task-record', 'completed'],
    dsh_project: w.project, dsh_status: 'completed', dsh_updated_at: Date.now(), dsh_source_session: collisionSession,
  }, '# Legacy turn three\n\n## Request\nTurn three\n\n## Final reply\nDone.\n\n## Execution evidence\nend event: 30.'))
  const turnOneSeqThree = await svc.recordTurn(w.project, { prompt: 'Turn one with endSeq 3', reply: 'ok', status: 'completed', tools: [], sessionId: collisionSession, turn: 1, endSeq: 3, time: Date.now() })
  assert.equal(turnOneSeqThree.created, true, 'turn 1 with endSeq 3 must not collide with legacy turn 3 file')
  assert.equal(turnOneSeqThree.path, join(journalDir, `${collisionHash}-1-3.md`))
})

test('replaySessionTurns binds each turn to its original (host, checkout) across workspace-root/change', async t => {
  const w = await workspace(t)
  const wt = await createLinkedWorktree(w.dir, w.project, 'wt-replay')
  const events = [
    { seq: 0, type: 'turn/start', time: 10, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 11, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn one in main checkout' }] } },
    { seq: 2, type: 'assistant/message', time: 12, data: { message: { content: [{ type: 'text', text: 'Done in main' }] } } },
    { seq: 3, type: 'turn/end', time: 13, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'workspace-root/change', time: 20, data: { cwd: wt } },
    { seq: 5, type: 'turn/start', time: 21, data: { turn: 2 } },
    { seq: 6, type: 'user/message', time: 22, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn two in linked worktree' }] } },
    { seq: 7, type: 'assistant/message', time: 23, data: { message: { content: [{ type: 'text', text: 'Done in worktree' }] } } },
    { seq: 8, type: 'turn/end', time: 24, data: { turn: 2, reason: { kind: 'completed' } } },
    { seq: 9, type: 'workspace-root/change', time: 30, data: { cwd: w.project, host: { id: 'ssh:remote', cwd: w.project } } },
    { seq: 10, type: 'turn/start', time: 31, data: { turn: 3 } },
    { seq: 11, type: 'user/message', time: 32, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn three on remote ssh host' }] } },
    { seq: 12, type: 'assistant/message', time: 33, data: { message: { content: [{ type: 'text', text: 'Done remotely' }] } } },
    { seq: 13, type: 'turn/end', time: 34, data: { turn: 3, reason: { kind: 'completed' } } },
  ]
  const session = { header: { id: 'multi-host-replay', origin: 'user', cwd: w.project }, seq: events.length, inheritedEventCount: 0, async readEvents(a, b) { return events.slice(a, b) } }
  const svc = memoryService(t, w, 'markdown', { captureTaskRecords: true })
  const r1 = await svc.recordTurn(await projectScope(w.project), { prompt: 'Turn one in main checkout', reply: 'Done in main', status: 'completed', tools: [], sessionId: 'multi-host-replay', turn: 1, endSeq: 3, time: 13 })
  assert.equal(r1.created, true)
  // Replaying turn 3 (on SSH host) fails closed with REMOTE_HOST_UNSUPPORTED; turns 1 & 2 bind to main & wt checkouts respectively.
  await assert.rejects(plugin.replaySessionTurns(session, svc), error => error.code === 'REMOTE_HOST_UNSUPPORTED')
  const journalDir = join(w.vault, 'projects', scopeOf(w.project), 'journal')
  const files = (await readdir(journalDir)).sort()
  assert.equal(files.length, 2, 'only local turns 1 and 2 are archived; remote turn 3 is rejected')
  const metas = await Promise.all(files.map(async f => decodeNote(await readFile(join(journalDir, f), 'utf8')).meta))
  assert.deepEqual(metas.map(m => [m.dsh_turn, m.dsh_checkout]).sort((a, b) => a[0] - b[0]), [[1, w.project], [2, wt]])
})

test('composable PTC tool root exposes memory tools inside run_code without crashing', { timeout: 15000 }, async t => {
  await isolateHome(t); crashCanary(t)
  const w = await workspace(t)
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  ctx.provide('ptcRuntime', {
    language: 'typescript',
    retainsState: false,
    resolve: spec => ({ ...spec, timeoutMs: 5000 }),
    async run(spec) {
      const fns = spec.bindings[0].functions
      const unwrap = v => v && typeof v === 'object' && 'value' in v ? v.value : v
      const saved = unwrap(await fns.project_memory_save({
        key: 'ptc-proof', title: 'PTC memory proof', kind: 'fact',
        summary: 'Memory tools run cleanly under the DSH 0.3.0 PTC root.', evidence: 'PTC test.', files: [],
      }))
      const found = unwrap(await fns.project_memory_search({ query: 'ptc-proof' }))
      return { output: [{ type: 'text', text: JSON.stringify({ saved: saved.key, found: found.records.map(r => r.key) }) }], outputTruncated: false }
    },
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'ptc' } })
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { database: w.database, knowledgeRoot: '', betterleaksCommand: '', projectRoot: '' })
  const agent = await harness.create('ptc-agent', { provider: 'test', model: 'test' }, { cwd: w.project })
  assert(ctx.tools.get('run_code', agent), 'PTC root exposes run_code')
  assert.equal(ctx.tools.get('project_memory_save', agent), undefined, 'under PTC root, direct lookup returns only run_code')
  const saveRun = await callTool(ctx, agent, 'run_code', { description: 'Save and search memory', code: '/* executed by mock ptcRuntime */' })
  assert.equal(saveRun.isError, false, JSON.stringify(saveRun.content))
  assert.match(JSON.stringify(saveRun.content), /ptc-proof/)
})

test('real plugin write paths survive SIGKILL both before and after publish/commit across Markdown notes, journals and SQLite', { timeout: 30000 }, async t => {
  const w = await workspace(t)
  const lib = new URL('../lib/', import.meta.url).href

  const spawnRealWriteAndKill = async (args) => {
    const childScript = `
      const { MemoryService } = await import(${JSON.stringify(lib + 'core/service.js')})
      const { SecretScanner } = await import(${JSON.stringify(lib + 'core/secrets.js')})
      const { SqliteStore } = await import(${JSON.stringify(lib + 'stores/sqlite-store.js')})
      const { MarkdownStore } = await import(${JSON.stringify(lib + 'stores/markdown-store.js')})
      const [mode, phase, database, vault, state, project, extra] = process.argv.slice(1)
      const scanner = new SecretScanner()
      const onWritePhase = async (hit) => {
        if (hit !== phase) return
        process.stdout.write('READY:' + hit + '\\n')
        await new Promise(() => {})
      }
      const service = new MemoryService({
        scanner, captureTaskRecords: true, stateDir: state,
        sqlite: () => new SqliteStore(database, { onWritePhase }),
        markdown: mode.startsWith('md-') ? () => new MarkdownStore({ root: vault, stateDir: state, scanner, onWritePhase }) : null,
      })
      if (mode === 'md-create') {
        await service.save(project, { key: extra, title: 'Real create ' + extra, kind: 'fact', summary: 'Created via real MemoryService.save for ' + extra, evidence: 'SIGKILL test.', files: [] }, 'crash-child')
      } else if (mode === 'md-update') {
        const [key, rev, token, marker] = JSON.parse(extra)
        await service.save(project, { key, title: 'Updated ' + key, kind: 'fact', summary: 'Updated via real MemoryService.save ' + marker, evidence: 'SIGKILL update test.', files: [], expected_revision: rev, expected_revision_token: token }, 'crash-child')
      } else if (mode === 'md-journal') {
        const [sessionId, endSeq, marker] = JSON.parse(extra)
        await service.recordTurn(project, { prompt: 'Real journal ' + marker, reply: 'Complete real journal reply ' + marker, status: 'completed', tools: ['read'], sessionId, turn: 1, endSeq, time: Date.now() })
      } else if (mode === 'sql-save') {
        const [key, rev, token, marker] = JSON.parse(extra)
        await service.save(project, { key, title: 'Real sqlite ' + key, kind: 'fact', summary: 'Saved via real SqliteStore.save ' + marker, evidence: 'SIGKILL sqlite test.', files: [], expected_revision: rev, ...(token ? { expected_revision_token: token } : {}) }, 'crash-child')
      }
      await service.close()
    `
    const child = spawn(process.execPath, ['--input-type=module', '--eval', childScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    await new Promise((resolve, reject) => {
      let buf = ''
      child.stdout.on('data', chunk => { buf += chunk; if (buf.includes(`READY:${args[1]}`)) resolve() })
      child.on('exit', code => reject(new Error(`child exited before READY:${args[1]} (code=${code}, stderr=${stderr})`)))
      child.on('error', reject)
    })
    child.kill('SIGKILL')
    const [code, signal] = await once(child, 'exit')
    assert.equal(code, null)
    assert.equal(signal, 'SIGKILL')
  }

  // --- 1. Markdown real create: before-publish & after-publish SIGKILL ---
  const factsDir = join(w.vault, 'projects', scopeOf(w.project), 'facts')
  const journalDir = join(w.vault, 'projects', scopeOf(w.project), 'journal')
  await spawnRealWriteAndKill(['md-create', 'before-publish', w.database, w.vault, w.state, w.project, 'real-create-pre'])
  await assert.rejects(stat(join(factsDir, 'real-create-pre.md')), { code: 'ENOENT' }, 'before-publish SIGKILL leaves no partial target .md')
  const mdSvc = memoryService(t, w, 'markdown', { captureTaskRecords: true })
  const preSearch = await mdSvc.search(w.project, 'real-create-pre')
  assert.equal(preSearch.status, 'degraded', 'pending PREPARED op reports degraded instead of healthy no-match')
  assert.deepEqual(preSearch.records, [])
  // Next real save reconciles the unpublished PREPARED intent and creates cleanly.
  const createdAfterPre = await mdSvc.save(w.project, { ...fact, key: 'real-create-pre', title: 'Recovered pre create', summary: 'Created after before-publish SIGKILL.' }, 'parent')
  assert.equal(createdAfterPre.key, 'real-create-pre')

  await spawnRealWriteAndKill(['md-create', 'after-publish', w.database, w.vault, w.state, w.project, 'real-create-post'])
  const postCreatePending = await mdSvc.search(w.project, 'real-create-post')
  assert.equal(postCreatePending.status, 'degraded', 'unfinalized post-publish create waits for reconciliation before recall')
  const postCreateOpId = postCreatePending.diagnostics.pending_operations.find(op => op.key === 'real-create-post').op_id
  const finalizedCreate = await mdSvc.reconcileOperation(w.project, postCreateOpId)
  assert.equal(finalizedCreate.outcome, 'COMMITTED')
  const foundPostCreate = await mdSvc.search(w.project, 'real-create-post')
  assert.equal(foundPostCreate.status, 'ok', 'reconciled after-publish SIGKILL exposes complete readable target .md')
  assert.match(foundPostCreate.records[0].summary, /Created via real MemoryService\.save/)
  // Update succeeds cleanly with the reconciled revision_token.
  await mdSvc.save(w.project, { ...fact, key: 'real-create-post', title: 'Updated after post-publish kill', summary: 'Updated cleanly after reconciliation.', expected_revision: foundPostCreate.records[0].revision, expected_revision_token: foundPostCreate.records[0].revision_token }, 'parent')

  // --- 2. Markdown real update: before-publish & after-publish SIGKILL ---
  const orig = await mdSvc.save(w.project, { ...fact, key: 'real-update', title: 'Update target', summary: 'ORIGINAL_INTACT_V1' }, 'parent')
  const origHash = await sha(orig.path)
  await spawnRealWriteAndKill(['md-update', 'before-publish', w.database, w.vault, w.state, w.project, JSON.stringify(['real-update', orig.revision, orig.revision_token, 'SHOULD_NOT_LAND'])])
  assert.equal(await sha(orig.path), origHash, 'before-publish SIGKILL keeps existing Markdown note byte-identical')
  const preUpdatePending = await mdSvc.search(w.project, 'real-update')
  assert.equal(preUpdatePending.status, 'degraded')
  const preUpdateOpId = preUpdatePending.diagnostics.pending_operations.find(op => op.key === 'real-update').op_id
  const revokedUpdate = await mdSvc.reconcileOperation(w.project, preUpdateOpId)
  assert.equal(revokedUpdate.outcome, 'NOT_APPLIED')
  const afterPreUpdate = await mdSvc.search(w.project, 'real-update')
  assert.match(afterPreUpdate.records[0].summary, /ORIGINAL_INTACT_V1/)

  await spawnRealWriteAndKill(['md-update', 'after-publish', w.database, w.vault, w.state, w.project, JSON.stringify(['real-update', orig.revision, orig.revision_token, 'LANDED_V2_AFTER_PUBLISH'])])
  const postUpdatePending = await mdSvc.search(w.project, 'real-update')
  assert.equal(postUpdatePending.status, 'degraded')
  const postUpdateOpId = postUpdatePending.diagnostics.pending_operations.find(op => op.key === 'real-update').op_id
  const finalizedUpdate = await mdSvc.reconcileOperation(w.project, postUpdateOpId)
  assert.equal(finalizedUpdate.outcome, 'COMMITTED')
  const afterPostUpdate = await mdSvc.search(w.project, 'real-update')
  assert.equal(afterPostUpdate.status, 'ok')
  assert.match(afterPostUpdate.records[0].summary, /LANDED_V2_AFTER_PUBLISH/)
  assert.notEqual(afterPostUpdate.records[0].revision, orig.revision)
  // Next writer updates V2 -> V3 with the new token.
  await mdSvc.save(w.project, { ...fact, key: 'real-update', title: 'Update V3', summary: 'CLEAN_V3_RECOVERY', expected_revision: afterPostUpdate.records[0].revision, expected_revision_token: afterPostUpdate.records[0].revision_token }, 'parent')

  // --- 3. Markdown real journal: before-publish & after-publish SIGKILL ---
  const preJHash = createHash('sha256').update('real-j-pre').digest('hex').slice(0, 16)
  await spawnRealWriteAndKill(['md-journal', 'before-publish', w.database, w.vault, w.state, w.project, JSON.stringify(['real-j-pre', 7, 'PRE_JOURNAL'])])
  await assert.rejects(stat(join(journalDir, `${preJHash}-1-7.md`)), { code: 'ENOENT' }, 'before-publish journal SIGKILL leaves no partial journal')
  const jPreRecovered = await mdSvc.recordTurn(w.project, { prompt: 'Real journal PRE_JOURNAL', reply: 'Recovered replay.', status: 'completed', tools: [], sessionId: 'real-j-pre', turn: 1, endSeq: 7, time: Date.now() })
  assert.equal(jPreRecovered.created, true)

  const postJHash = createHash('sha256').update('real-j-post').digest('hex').slice(0, 16)
  await spawnRealWriteAndKill(['md-journal', 'after-publish', w.database, w.vault, w.state, w.project, JSON.stringify(['real-j-post', 9, 'POST_JOURNAL'])])
  const jPostRaw = await readFile(join(journalDir, `${postJHash}-1-9.md`), 'utf8')
  assert.match(jPostRaw, /Complete real journal reply POST_JOURNAL/)
  // Replaying after post-publish SIGKILL deduplicates cleanly after dead lock takeover.
  const jPostDup = await mdSvc.recordTurn(w.project, { prompt: 'Real journal POST_JOURNAL', reply: 'Duplicate.', status: 'completed', tools: [], sessionId: 'real-j-post', turn: 1, endSeq: 9, time: Date.now() })
  assert.equal(jPostDup.created, false)
  assert.equal(jPostDup.duplicate, 'end-seq')
  await mdSvc.close()

  // --- 4. SQLite real save: before-commit & after-commit SIGKILL ---
  const sqlState = join(w.dir, 'sql-crash-state')
  const sqlSvc = memoryService(t, { ...w, state: sqlState }, 'sqlite')
  await sqlSvc.save(w.project, { ...fact, key: 'sql-base', title: 'SQLite base', summary: 'SQL_BASE_INTACT' }, 'parent')
  await sqlSvc.close()

  await spawnRealWriteAndKill(['sql-save', 'before-commit', w.database, w.vault, sqlState, w.project, JSON.stringify(['sql-pre-commit', 0, null, 'UNCOMMITTED_MARKER'])])
  const sqlAfterPre = memoryService(t, { ...w, state: sqlState }, 'sqlite')
  const sqlPrePending = await sqlAfterPre.search(w.project, 'sql-pre-commit')
  assert.equal(sqlPrePending.status, 'degraded')
  const sqlPreOpId = sqlPrePending.diagnostics.pending_operations.find(op => op.key === 'sql-pre-commit').op_id
  assert.equal((await sqlAfterPre.reconcileOperation(w.project, sqlPreOpId)).outcome, 'NOT_APPLIED')
  assert.deepEqual((await sqlAfterPre.search(w.project, '')).records.map(r => r.key), ['sql-base'], 'before-commit SIGKILL rolls back uncommitted real SQLite save')
  await sqlAfterPre.close()

  await spawnRealWriteAndKill(['sql-save', 'after-commit', w.database, w.vault, sqlState, w.project, JSON.stringify(['sql-post-commit', 0, null, 'COMMITTED_MARKER'])])
  const sqlAfterPost = memoryService(t, { ...w, state: sqlState }, 'sqlite')
  const sqlPostPending = await sqlAfterPost.search(w.project, 'COMMITTED_MARKER')
  assert.equal(sqlPostPending.status, 'degraded')
  const sqlPostOpId = sqlPostPending.diagnostics.pending_operations.find(op => op.key === 'sql-post-commit').op_id
  assert.equal((await sqlAfterPost.reconcileOperation(w.project, sqlPostOpId)).outcome, 'COMMITTED')
  const postFound = await sqlAfterPost.search(w.project, 'COMMITTED_MARKER')
  assert.equal(postFound.status, 'ok', 'reconciled after-commit SIGKILL keeps committed real SQLite save and FTS intact')
  assert.equal(postFound.records[0].key, 'sql-post-commit')
  await sqlAfterPost.save(w.project, { ...fact, key: 'sql-followup', title: 'SQLite followup', summary: 'Followup write succeeds after SQLite SIGKILL.' }, 'parent')
  assert.equal((await sqlAfterPost.search(w.project, '')).records.length, 3)
  await sqlAfterPost.close()
})

test('interleaved external atomic edits and plugin saves never corrupt notes or silently lose history', { timeout: 15000 }, async t => {
  const w = await workspace(t)
  const svc = memoryService(t, w, 'markdown')
  const first = await svc.save(w.project, { ...fact, key: 'race-obsidian', summary: 'Initial content.' }, 's0')
  const notePath = first.path
  const baseRaw = await readFile(notePath, 'utf8')

  // External editor performs rapid atomic saves while the plugin concurrently attempts updates.
  let extDone = false
  const externalEdits = (async () => {
    for (let i = 1; i <= 20; i++) {
      const tmp = `${notePath}.ext-${i}.tmp`
      await writeFile(tmp, baseRaw.replace('Initial content.', `External atomic edit #${i}.`))
      const { rename } = await import('node:fs/promises')
      await rename(tmp, notePath)
      await new Promise(r => setTimeout(r, 8))
    }
    extDone = true
  })()

  let savedCount = 0, conflictCount = 0
  while (!extDone || savedCount + conflictCount < 5) {
    const found = await svc.search(w.project, 'race-obsidian')
    const rec = found.records[0]
    const rev = rec?.revision ?? first.revision
    const tok = rec?.revision_token ?? first.revision_token
    try {
      await svc.save(w.project, { ...fact, key: 'race-obsidian', summary: `Plugin save attempt ${savedCount + conflictCount + 1}.`, expected_revision: rev, expected_revision_token: tok }, 'plugin-race')
      savedCount++
    } catch (error) {
      assert(error.code === 'REVISION_CONFLICT' || error.code === 'NOTE_LOCKED' || error.code === 'STORE_BUSY', `unexpected race error: ${error.code || error.message}`)
      conflictCount++
    }
    if (savedCount + conflictCount >= 25) break
  }
  await externalEdits

  // Final file on disk must be intact, valid YAML frontmatter + body, and every plugin replacement kept a history copy.
  const finalRaw = await readFile(notePath, 'utf8')
  const finalParsed = decodeNote(finalRaw)
  assert.equal(finalParsed.meta.dsh_key, 'race-obsidian')
  assert.match(finalParsed.body, /(External atomic edit #|Plugin save attempt )/)
  const historyFiles = await readdir(join(w.state, 'history')).catch(() => [])
  assert(historyFiles.length >= savedCount, `expected at least ${savedCount} history backups, got ${historyFiles.length}`)
  for (const h of historyFiles) {
    const parsedHistory = decodeNote(await readFile(join(w.state, 'history', h), 'utf8'))
    assert.equal(parsedHistory.meta.dsh_key, 'race-obsidian')
  }
  await svc.close()
})

test('MarkdownStore no-hardlink fallback publishes via atomic rename and rejects pre-existing targets', async t => {
  const w = await workspace(t)
  const scanner = new SecretScanner()
  t.after(() => scanner.close())
  const enotsupLink = async () => { throw Object.assign(new Error('hardlink unsupported'), { code: 'ENOTSUP' }) }
  const store = new MarkdownStore({ root: w.vault, stateDir: w.state, scanner, linkFile: enotsupLink })
  t.after(() => store.close())

  // 1. Fresh create succeeds via .tmp + lstat + rename when link() fails with ENOTSUP.
  const created = await store.save(w.project, { key: 'no-link-note', title: 'No hardlink note', kind: 'fact', summary: 'Published atomically via rename.', evidence: 'ENOTSUP test.', expected: 0 }, [], 's1')
  assert.match(await readFile(created.path, 'utf8'), /Published atomically via rename\./)

  // 2. If a target already exists when ENOTSUP fallback runs, lstat catches it and surfaces REVISION_CONFLICT.
  const factsDir = join(w.vault, 'projects', scopeOf(w.project), 'facts')
  const externalPath = join(factsDir, 'ext-existing.md')
  await writeFile(externalPath, 'EXTERNAL_PREEXISTING_CONTENT')
  const preHash = await sha(externalPath)
  await assert.rejects(
    store.save(w.project, { key: 'ext-existing', title: 'Should not clobber', kind: 'fact', summary: 'Blocked.', evidence: 'ENOTSUP.', expected: 0 }, [], 's2'),
    error => error.code === 'REVISION_CONFLICT',
  )
  assert.equal(await sha(externalPath), preHash, 'pre-existing external file is untouched on REVISION_CONFLICT')
})
