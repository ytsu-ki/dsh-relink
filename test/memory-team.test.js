// End-to-end plugin lifecycle tests against DSH 0.3.0-rc.2 AgentLoop (Native and PTC roots).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, mkdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as plugin from '../lib/memory-team.js'
import { RECALL_SOURCE } from '../lib/dsh/recall.js'
import { isolateHome, crashCanary, cleanup, removeTree, callTool } from './helpers.js'

async function setup(t, { response = null, config = {}, tools = undefined } = {}) {
  await isolateHome(t); crashCanary(t)
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-team-test-')))
  cleanup(t, () => removeTree(dir))
  await mkdir(join(dir, '.git'))
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, ...(tools ? { tools } : {}) })
  const harness = await mountAgentLoopTestHarness(ctx)
  const received = []
  class Adapter extends LlmAdapter {
    async *stream(options) {
      received.push(options)
      if (response) { yield* response(options, received.length); return }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  const fullConfig = { database: join(dir, 'memory.sqlite'), knowledgeRoot: '', betterleaksCommand: '', projectRoot: '', ...config }
  const fiber = ctx.plugin(plugin, fullConfig)
  await fiber
  const agent = await harness.create('parent', { provider: 'test', model: 'test' }, { cwd: dir })
  const invoke = (name, args, a = agent) => callTool(ctx, a, name, args)
  return { ctx, dir, fiber, agent, invoke, received, harness }
}

test('real agent admission persists one bounded recall message with form=recall and excludes stale evidence', { timeout: 8000 }, async t => {
  const f = await setup(t)
  assert(f.ctx.tools.get('project_memory_search'))
  assert(f.ctx.tools.get('project_memory_save'))
  assert(f.ctx.tools.get('project_memory_forget'))
  assert(f.ctx.tools.get('project_memory_status'))
  assert.equal(f.ctx.tools.get('team_start'), undefined, 'team_start removed in 0.7.0')
  assert.equal(f.ctx.tools.get('team_wait'), undefined, 'team_wait removed in 0.7.0')
  assert.equal(f.ctx.tools.get('workflow_status'), undefined, 'workflow_status disabled by default')

  await writeFile(join(f.dir, 'layout.js'), 'one')
  const saved = await f.invoke('project_memory_save', { key: 'viewport', title: '1440px viewport', kind: 'pitfall', summary: 'Close the overlay before measuring.', evidence: 'Local fixture verified occlusion.', files: ['layout.js'] })
  assert.equal(saved.isError, false, JSON.stringify(saved))
  f.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the 1440px viewport' }] }))
  await f.agent.whenIdle()
  assert.equal(f.received.length, 1)
  const events = await f.agent.session.readEvents(0, f.agent.session.seq)
  const records = events.filter(event => event.type === 'user/message' && event.data.source.kind === RECALL_SOURCE)
  assert.equal(records.length, 1)
  assert.equal(records[0].data.source.form, 'recall')
  assert.match(records[0].data.content[0].text, /<dsh_memory>[\s\S]*Close the overlay[\s\S]*<\/dsh_memory>/)
  assert(f.received[0].messages.some(message => message.source?.kind === RECALL_SOURCE))

  await writeFile(join(f.dir, 'layout.js'), 'two')
  const search = await f.invoke('project_memory_search', { query: 'viewport' })
  assert.deepEqual(search.value.records, [])
  const stale = await f.invoke('project_memory_search', { query: 'viewport', include_stale: true })
  assert.equal(stale.value.records[0].stale, 'files-changed')

  await f.fiber.dispose()
  assert.equal(f.ctx.tools.get('project_memory_search'), undefined)
  assert.equal(f.ctx.tools.get('project_memory_save'), undefined)
  assert.equal(f.ctx.tools.get('project_memory_status'), undefined)
})

test('fresh sessions recall saved evidence only in matching project and stay silent on fresh no-match', { timeout: 8000 }, async t => {
  const f = await setup(t), other = await realpath(await mkdtemp(join(tmpdir(), 'dsh-recall-other-')))
  cleanup(t, () => removeTree(other))
  await mkdir(join(other, '.git'))
  await writeFile(join(f.dir, 'source.txt'), 'version one')
  const answer = `EVIDENCE-${randomUUID()}`
  const saved = await f.invoke('project_memory_save', { key: 'fresh-proof', title: 'fresh-proof', kind: 'fact', summary: answer, evidence: 'Synthetic acceptance evidence.', files: ['source.txt'] })
  assert.equal(saved.isError, false)

  const status = (await f.invoke('project_memory_status', {})).value
  assert.equal(status.plugin_version, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version)
  assert.equal(status.engine, 'local')
  assert.equal(status.read_only, false)
  assert.equal(status.capture_task_records, false)
  assert.equal(status.recall_task_records, false)
  assert.equal(status.workflow_status_enabled, false)
  assert.equal(status.runtime.node, process.versions.node)
  assert.equal(status.scope.source, 'git')
  assert.equal(status.backend, 'sqlite'); assert.equal(status.health, 'ok')
  assert.deepEqual(status.configuration.problems, [])
  assert.equal(status.database, join(f.dir, 'memory.sqlite'))

  const ask = async (id, cwd, query) => {
    const agent = await f.harness.create(id, { provider: 'test', model: 'test' }, { cwd })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: query }] }))
    await agent.whenIdle()
    const request = f.received.find(request => request.sessionId === id)
    assert(request, 'the real AgentLoop must enter a model request')
    return request.messages.filter(message => message.source?.kind === RECALL_SOURCE)
  }

  const hit = await ask('fresh-hit', f.dir, 'What is fresh-proof?')
  assert.equal(hit.length, 1)
  assert(hit[0].content[0].text.includes(answer))

  // Fresh no-match turns stay completely silent instead of injecting boilerplate.
  for (const [id, cwd, query] of [['unrelated', f.dir, 'zzzz-unrelated-needle'], ['other-project', other, 'What is fresh-proof?']]) {
    const recalled = await ask(id, cwd, query)
    assert.deepEqual(recalled, [], `${id} should inject nothing on fresh no-match`)
  }

  await writeFile(join(f.dir, 'source.txt'), 'version two')
  const stale = await ask('stale-session', f.dir, 'What is fresh-proof?')
  assert.deepEqual(stale, [], 'stale evidence is not recalled and fresh no-match stays silent')

  await f.fiber.dispose()
  await f.ctx.plugin(plugin, { database: join(f.dir, 'memory.sqlite'), knowledgeRoot: '', betterleaksCommand: '', projectRoot: f.dir })
  assert.equal((await f.invoke('project_memory_status', {})).value.scope.source, 'explicit')
  assert.equal((await f.invoke('project_memory_status', {}, await f.harness.create('outside-explicit', { provider: 'test', model: 'test' }, { cwd: other }))).value.project, other)
})

test('opt-in workflow_status reports read-only turn timing without injecting reminders or system prompt', { timeout: 8000 }, async t => {
  const f = await setup(t, {
    config: { enableWorkflowStatus: true },
    response: async function* (_request, count) {
      if (count <= 4) {
        const block = { type: 'tool-call', id: `probe-${count}`, name: 'fixture_probe', arguments: '{"path":"fixture"}' }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Final verified answer' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  })
  assert(f.ctx.tools.get('workflow_status'))
  f.ctx.tools.register({
    name: 'fixture_probe', description: 'Fixture probe', parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'same visible result' }] },
    execute: async () => ({ value: 'same' }),
  })
  f.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Diagnose fixture' }] }))
  await f.agent.whenIdle()
  assert.equal(f.received.length, 5)
  const events = await f.agent.session.readEvents(0, f.agent.session.seq)
  assert.equal(events.filter(event => event.type === 'user/message' && event.data.source?.kind === 'dsh-efficiency').length, 0, 'no reminder notices are injected')
  assert.equal(events.filter(event => event.type === 'user/message' && event.data.source?.kind === 'dsh-workflow').length, 0, 'no SVG workflow injected')
  const status = await f.invoke('workflow_status', {})
  assert.equal(status.isError, false)
  assert.equal(status.value.steps, 5)
  assert.equal(status.value.tool_calls, 4)
  assert.equal(status.value.running, false)
  assert.equal(Object.values(status.value.time_ms).reduce((a, b) => a + b, 0), status.value.observed_wall_ms)
})

test('recall in one session is resent only when changed; supersession fires once after hits and stays silent afterwards', { timeout: 8000 }, async t => {
  const f = await setup(t)
  await f.invoke('project_memory_save', { key: 'viewport', title: '1440px viewport overlay', kind: 'pitfall', summary: 'Close the cookie overlay before measuring the checkout button at 1440px.', evidence: 'Playwright trace showed the overlay.', files: [] })
  const turn = async text => {
    const before = f.received.length
    f.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await f.agent.whenIdle()
    const added = f.received.slice(before)
    const latest = added[0].messages.filter(message => message.source?.kind === RECALL_SOURCE)
    return latest.at(-1)?.content[0].text ?? null
  }
  const first = await turn('The checkout button at 1440px is unclickable because of the cookie overlay.')
  assert.match(first, /Verified findings:/); assert.match(first, /Close the cookie overlay/)
  const again = await turn('Still about the 1440px cookie overlay on the checkout button.')
  assert.match(again, /unchanged since the previous recall/); assert(again.length < 400, 'an unchanged recall is a short pointer')
  const unrelated = await turn('Write a haiku about autumn leaves.')
  assert.match(unrelated, /no matching current records/, 'a no-match notice supersedes earlier records')
  const quiet = f.received.length
  f.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Another haiku about winter snow.' }] }))
  await f.agent.whenIdle()
  const events = await f.agent.session.readEvents(0, f.agent.session.seq)
  const recalls = events.filter(event => event.type === 'user/message' && event.data.source?.kind === RECALL_SOURCE)
  assert.equal(recalls.length, 3, 'a second consecutive no-match adds nothing')
  assert.equal(f.received.length, quiet + 1)
  assert.deepEqual(recalls.map(event => event.data.source.recall.records), [1, 1, 0])
})

test('activation creates no files, processes or handles; a missing vault is reported, never recreated', { timeout: 8000 }, async t => {
  await isolateHome(t); crashCanary(t)
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-lazy-')))
  cleanup(t, () => removeTree(dir))
  const project = join(dir, 'project'); await mkdir(join(project, '.git'), { recursive: true })
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  const resources = process.getActiveResourcesInfo().length
  const config = { database: join(dir, 'data', 'memory.sqlite'), knowledgeRoot: join(dir, 'missing-vault'), knowledgeProject: '', basicMemoryCommand: '/nonexistent/basic-memory', basicMemoryConfig: join(dir, 'state'), betterleaksCommand: '', projectRoot: '' }
  const fiber = ctx.plugin(plugin, config); await fiber
  for (const path of [join(dir, 'data'), join(dir, 'missing-vault'), join(dir, 'state')]) await assert.rejects(stat(path), { code: 'ENOENT' }, `${path} must not exist after activation`)
  assert.equal(process.getActiveResourcesInfo().length, resources, 'activation starts no process, watcher or timer')
  const agent = await harness.create('lazy', { provider: 'test', model: 'test' }, { cwd: project })
  const search = await callTool(ctx, agent, 'project_memory_search', { query: 'anything at all here' })
  assert.equal(search.value.status, 'unavailable'); assert.equal(search.value.diagnostics.code, 'VAULT_MISSING')
  const status = (await callTool(ctx, agent, 'project_memory_status', {})).value
  assert.equal(status.backend, 'markdown'); assert.equal(status.health, 'unavailable')
  assert.match(status.basic_memory, /not started by this plugin/)
  await assert.rejects(stat(join(dir, 'missing-vault')), { code: 'ENOENT' })
  await fiber.dispose()
  assert.equal(ctx.tools.get('project_memory_search'), undefined)
})

test('invalid local settings disable memory with a diagnostic while the host keeps working', { timeout: 8000 }, async t => {
  const home = await isolateHome(t); crashCanary(t)
  await mkdir(join(home, '.local/share/dsh-memory-team'), { recursive: true })
  await writeFile(join(home, '.local/share/dsh-memory-team/settings.json'), '{ not json')
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-badconfig-')))
  cleanup(t, () => removeTree(dir))
  await mkdir(join(dir, '.git'))
  const ctx = new Context()
  cleanup(t, () => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  const received = []
  class Adapter extends LlmAdapter {
    async *stream(options) { received.push(options); yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  await ctx.plugin(plugin, { database: join(dir, 'memory.sqlite') })
  const agent = await harness.create('badconfig', { provider: 'test', model: 'test' }, { cwd: dir })
  const status = (await callTool(ctx, agent, 'project_memory_status', {})).value
  assert.deepEqual(status.configuration.problems, ['local settings file is not valid JSON'])
  assert.equal(status.health, 'unavailable'); assert.equal(status.health_diagnostics.code, 'CONFIGURATION_ERROR')
  assert.equal((await callTool(ctx, agent, 'project_memory_save', { key: 'k', title: 'Title here', kind: 'fact', summary: 'A summary.', evidence: 'Evidence.', files: [] })).isError, true)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix the login page layout.' }] }))
  await agent.whenIdle()
  const notice = received[0].messages.find(message => message.source?.kind === RECALL_SOURCE)
  assert.match(notice.content[0].text, /Project memory is unavailable \(CONFIGURATION_ERROR\)/)
  const events = await agent.session.readEvents(0, agent.session.seq)
  assert.equal(events.at(-1).type, 'turn/end', 'the main task completes')
})
