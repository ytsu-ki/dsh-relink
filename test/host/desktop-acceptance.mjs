// Real-host acceptance on macOS against DeepSeek Harness 0.3.0-rc.2 (Electron in Node mode,
// the exact process model the desktop app uses for plugins) with isolated HOME and DSH_HOME.
// Every startup run AND every functional probe individually verifies exit code 0, zero plugin
// stderr errors, captured model request(s) carrying the probe prompt, zero memory-outage notices,
// and an explicit in-process `project_memory_search` health/status binding for every negative or
// isolation check. Same-basename isolation gives repo B the exact same evidence file as repo A,
// proves B saves and recalls its own record (positive control), and then proves B's healthy
// `include_stale: true` search returns `no-match` for repo A's record (negative control).
// Any failed check forces exit code 1.
//
//   node test/host/desktop-acceptance.mjs --package /abs/dsh-relink-0.7.0-beta.1.tgz
//     [--label v07] [--app "/Applications/DeepSeek Harness.app"] [--reps 5]
//     [--backend sqlite|markdown] [--out /abs/receipt.json] [--no-plugin] [--keep]
import { parseArgs } from 'node:util'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join, basename, dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { terms } from '../../lib/core/text.js'
import { encodeNote, scopeOf, revisionOf } from '../../lib/stores/note.js'

const { values } = parseArgs({ options: {
  app: { type: 'string', default: '/Applications/DeepSeek Harness.app' },
  package: { type: 'string' },
  label: { type: 'string', default: 'run' },
  reps: { type: 'string', default: '5' },
  backend: { type: 'string', default: 'sqlite' },
  out: { type: 'string', default: '' },
  'no-plugin': { type: 'boolean', default: false },
  keep: { type: 'boolean', default: false },
  'plugin-id': { type: 'string', default: '' },
} })

assert(values.backend === 'sqlite' || values.backend === 'markdown', '--backend must be sqlite or markdown')
if (!values['no-plugin']) assert(values.package, '--package is required unless --no-plugin is set')

const sha256File = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const packagePath = values['no-plugin'] ? null : resolve(values.package)
const packageSha256 = packagePath ? await sha256File(packagePath) : null

const pluginId = values['plugin-id'] || /^(.+?)-\d+\.\d+\.\d+/.exec(basename(packagePath ?? ''))?.[1] || 'dsh-relink'
const electron = join(values.app, 'Contents/MacOS/DeepSeek Harness')
const cli = join(values.app, 'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-host-acceptance-')))
const home = join(root, 'home'), dshHome = join(root, 'dsh')
const project = join(root, 'client-a', 'project')
const sameBasenameProject = join(root, 'client-b', 'project')
const worktree = join(root, 'wt-feat')
const vault = join(root, 'vault')
const defaultDbPath = join(root, 'data', 'memory.sqlite')

for (const dir of [
  home,
  join(project, '.git', 'worktrees', 'wt-feat'),
  join(project, 'src'),
  join(sameBasenameProject, '.git'),
  join(sameBasenameProject, 'src'),
  join(worktree, 'src'),
  vault,
]) {
  await mkdir(dir, { recursive: true })
}
await writeFile(join(project, '.git', 'worktrees', 'wt-feat', 'commondir'), '../..\n')
await writeFile(join(worktree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'wt-feat')}\n`)
await writeFile(join(project, 'src', 'app.js'), 'main-branch-v1')
// Give same-basename repo B the EXACT same evidence file as repo A so isolation failure cannot hide behind staleness.
await writeFile(join(sameBasenameProject, 'src', 'app.js'), 'main-branch-v1')
await writeFile(join(worktree, 'src', 'app.js'), 'feat-branch-v2')

const percentile = (arr, p) => {
  const s = [...arr].filter(v => Number.isFinite(v)).sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] : null
}

let legacyExpectedRev = 1
let migratedExpectedRev = 1

// --- Local fake model: OpenAI chat-completions streaming with scripted tool calls. ---
const requests = []
let firstRequestAt = null
const chunk = (res, delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('\n') : ''
const server = createServer((req, res) => {
  let body = ''
  req.on('data', data => { body += data })
  req.on('end', () => {
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(404).end(); return }
    firstRequestAt ??= performance.now()
    const request = JSON.parse(body)
    requests.push({ at: performance.now(), body: request })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const last = request.messages.at(-1)
    const prompt = request.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n')
    const call = (name, args) => {
      chunk(res, { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name, arguments: '' } }] })
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] })
      chunk(res, {}, 'tool_calls')
    }
    const searchMatch = /SEARCH_PROBE::(\{[^\n]+\})/.exec(prompt)
    if (last.role === 'tool') { chunk(res, { role: 'assistant', content: 'ACK' }); chunk(res, {}, 'stop') }
    else if (searchMatch) call('project_memory_search', JSON.parse(searchMatch[1]))
    else if (prompt.includes('STATUS_PROBE')) call('project_memory_status', {})
    else if (prompt.includes('SAVE_PROBE')) call('project_memory_save', { key: 'host-acceptance', title: 'Host acceptance kestrel', kind: 'fact', summary: 'The kestrel marker HOSTMARKER was saved through the real host.', evidence: 'Desktop acceptance run.', files: ['src/app.js'] })
    else if (prompt.includes('SAVE_OTHER_B_PROBE')) call('project_memory_save', { key: 'beta-linnet-note', title: 'Beta linnet protocol', kind: 'fact', summary: 'OTHERREPOB_PAYLOAD applies strictly to beta linnet checkout.', evidence: 'Same-basename positive control.', files: ['src/app.js'] })
    else if (prompt.includes('SAVE_WT_PROBE')) call('project_memory_save', { key: 'wt-acceptance', title: 'Worktree branch falcon', kind: 'fact', summary: 'The falcon marker WTMARKER was saved in the linked worktree.', evidence: 'Worktree checkout check.', files: ['src/app.js'] })
    else if (prompt.includes('MIGRATE_LEGACY_WT_PROBE')) call('project_memory_save', { key: 'wt-deploy-rule', title: 'Modern osprey glider telemetry', kind: 'fact', summary: 'MIGRATEDOSPREY enforces glider wing telemetry after upgrade.', evidence: 'Real host migration probe.', files: [], expected_revision: legacyExpectedRev })
    else if (prompt.includes('FORGET_MIGRATED_WT_PROBE')) call('project_memory_forget', { key: 'wt-deploy-rule', expected_revision: migratedExpectedRev })
    else { chunk(res, { role: 'assistant', content: 'Done' }); chunk(res, {}, 'stop') }
    res.write('data: [DONE]\n\n'); res.end()
  })
})
server.listen(0, '127.0.0.1'); await once(server, 'listening')
const port = server.address().port

const env = {
  HOME: home, DSH_HOME: dshHome,
  DSH_DESKTOP_NODE_EXECUTABLE: electron,
  PATH: `${join(values.app, 'Contents/Resources/runtime/bin')}:${join(values.app, 'Contents/Resources/runtime/primary-runtime/dependencies/node/bin')}:/usr/bin:/bin`,
  ELECTRON_RUN_AS_NODE: '1', DSH_FAKE_MODEL_KEY: 'local-test-only', LANG: 'en_US.UTF-8',
  DSH_TELEMETRY_OTLP_URL: 'http://127.0.0.1:9/v1/logs',
  npm_config_store_dir: join(homedir(), 'Library/pnpm/store'),
}
const dsh = (args, cwd = project) => new Promise((resolvePromise, reject) => {
  const started = performance.now()
  const child = spawn(electron, ['--expose-internals', cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += data }); child.stderr.on('data', data => { stderr += data })
  child.on('error', reject)
  child.on('close', code => resolvePromise({ code, stdout, stderr, ms: performance.now() - started }))
})

const writePatch = async (profile, pluginOverrides = null) => {
  const pluginBlock = values['no-plugin'] ? '' : `
- id: ${pluginId}
  config:
    database: ${JSON.stringify(pluginOverrides?.database ?? defaultDbPath)}
    knowledgeRoot: ${JSON.stringify(pluginOverrides?.knowledgeRoot ?? (values.backend === 'markdown' ? vault : ''))}
    knowledgeProject: ${JSON.stringify(pluginOverrides?.knowledgeProject ?? '')}
    basicMemoryConfig: ${JSON.stringify(pluginOverrides?.stateDir ?? join(root, 'state'))}
    betterleaksCommand: ''
    projectRoot: ''
    readOnly: ${pluginOverrides?.readOnly ? 'true' : 'false'}
    captureTaskRecords: ${pluginOverrides?.captureTaskRecords ? 'true' : 'false'}`
  await writeFile(join(profile, 'cordis.patch.yml'), `
- id: llm-pi-ai
  config:
    providers:
      local-fake:
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        apiKeyEnv: DSH_FAKE_MODEL_KEY
        models:
          - id: fake-model
            contextWindow: 64000
            maxTokens: 2048
            input: [text]
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: local-fake
    model: fake-model
- id: otel
  disabled: true
- id: session-telemetry-otel
  disabled: true
- id: session-title-llm
  disabled: true${pluginBlock}
`)
}

async function seedLegacyWorktreeRecord(backend) {
  const title = 'Ancient zeppelin ballast calibration'
  const summary = 'LEGACYWTMARKER requires zeppelin ballast calibration before launch.'
  const evidence = 'Legacy 0.6 worktree seed.'
  if (backend === 'sqlite') {
    const db = new DatabaseSync(defaultDbPath)
    try {
      const { lastInsertRowid } = db.prepare('INSERT INTO memories(project,key,revision,title,kind,summary,evidence,files,source_session,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(worktree, 'wt-deploy-rule', 1, title, 'fact', summary, evidence, '[]', 'legacy-06', Date.now())
      db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)')
        .run(lastInsertRowid, terms(`wt-deploy-rule ${title}`).join(' '), terms(`${summary} ${evidence}`).join(' '))
      return 1
    } finally { db.close() }
  }
  const dir = join(vault, 'projects', scopeOf(worktree), 'facts')
  await mkdir(dir, { recursive: true })
  const raw = encodeNote({
    title, type: 'note', tags: ['dsh', 'verified'],
    dsh_project: worktree, dsh_key: 'wt-deploy-rule', dsh_kind: 'fact',
    dsh_status: 'verified', dsh_updated_at: Date.now(), dsh_files: [], dsh_source_session: 'legacy-06',
  }, `# ${title}\n\n## Conclusion\n${summary}\n\n## Evidence\n${evidence}\n\n## Search terms\nzeppelin ballast calibration`)
  await writeFile(join(dir, 'wt-deploy-rule.md'), raw)
  return revisionOf(raw)
}

const hasPluginStderrError = stderr => /(dsh-relink|dsh-memory-team)[^\n]*(fail|error)/i.test(String(stderr ?? ''))
const hasOutageNotice = messages => /Project memory is (unavailable|withheld|degraded)/i.test(JSON.stringify(messages ?? []))
const parseToolJson = run => {
  const msg = run.requests.at(-1)?.messages?.find(m => m.role === 'tool')
  if (!msg) return null
  try { return JSON.parse(textOf(msg.content)) } catch { return null }
}

const expectedChecks = values['no-plugin']
  ? {
      all_exit_zero: true,
      all_startup_captured_requests: true,
      stderr_mentions_plugin_error: false,
    }
  : {
      all_exit_zero: true,
      all_startup_captured_requests: true,
      all_probes_exit_zero: true,
      all_probes_captured_requests: true,
      stderr_mentions_plugin_error: false,
      host_plugin_entry: true,
      default_tools: true,
      retired_tools_absent: true,
      system_prompt_section: true,
      fresh_no_match_silent: true,
      status_healthy: true,
      save_tool_result: true,
      restart_recall: true,
      worktree_shared_project: true,
      worktree_stale_evidence_excluded: true,
      worktree_save: true,
      worktree_own_recall: true,
      main_excludes_worktree_branch_evidence: true,
      legacy_worktree_upgrade_recall: true,
      legacy_worktree_migrate_blocks_old_phrase: true,
      legacy_worktree_delete_prevents_resurrection: true,
      same_basename_b_positive_recall: true,
      same_basename_isolated: true,
      readonly_exit_zero: true,
      readonly_write_tools_hidden: true,
      readonly_zero_db_dir: true,
      readonly_zero_state_dir: true,
      ...(values.backend === 'sqlite'
        ? { readonly_existing_db_still_recalls: true, readonly_existing_db_bytes_unchanged: true }
        : { default_zero_journals: true, readonly_markdown_still_recalls: true }),
    }

const result = {
  timestamp: new Date().toISOString(),
  label: values.label,
  backend: values.backend,
  plugin: !values['no-plugin'],
  package_path: packagePath,
  package_sha256: packageSha256,
  app_path: values.app,
  harness_node_version: process.version,
  host: null,
  runs: [],
  probes: {},
  latency_ms: {},
  checks: {},
  failed_checks: [],
  passed: false,
}

const recordProbe = (name, run, { expectPrompt, expectTool = false, expectSearch = false } = {}) => {
  const minRequests = (expectTool || expectSearch) ? 2 : 1
  const exitZero = run.code === 0
  const noPluginStderr = !hasPluginStderrError(run.stderr)
  const capturedRequests = run.requests.length >= minRequests
  const firstMessages = run.requests[0]?.messages ?? []
  const promptReachedModel = Boolean(capturedRequests && Array.isArray(firstMessages) && firstMessages.length >= 2 && JSON.stringify(firstMessages).includes(expectPrompt))
  const noOutageNotice = !hasOutageNotice(firstMessages)
  const toolPayload = (expectTool || expectSearch) ? parseToolJson(run) : null
  const toolRoundtrip = !(expectTool || expectSearch) || Boolean(toolPayload !== null)
  const searchSummary = expectSearch && toolPayload
    ? {
        status: toolPayload.status,
        project: toolPayload.project,
        checkout: toolPayload.checkout,
        backend: toolPayload.diagnostics?.backend ?? null,
        records_count: Array.isArray(toolPayload.records) ? toolPayload.records.length : null,
        keys: Array.isArray(toolPayload.records) ? toolPayload.records.map(r => r.key) : [],
        stale: Array.isArray(toolPayload.records) ? toolPayload.records.map(r => r.stale ?? null) : [],
      }
    : null
  const ok = exitZero && noPluginStderr && capturedRequests && promptReachedModel && noOutageNotice && toolRoundtrip
  const entry = {
    code: run.code,
    wall_ms: run.wall_ms,
    requests_count: run.requests.length,
    exit_zero: exitZero,
    no_plugin_stderr: noPluginStderr,
    captured_requests: capturedRequests,
    prompt_reached_model: promptReachedModel,
    no_outage_notice: noOutageNotice,
    tool_roundtrip: toolRoundtrip,
    ...(searchSummary ? { search: searchSummary } : {}),
    ok,
  }
  result.probes[name] = entry
  return { entry, toolPayload }
}

let fatalError = null
try {
  const help = await dsh(['--profile', 'headless', '--help'])
  assert.equal(help.code, 0, help.stderr)
  const profile = join(dshHome, 'profiles', 'headless')
  if (!values['no-plugin']) {
    const add = await dsh(['plugin', '--profile', 'headless', 'add', packagePath], profile)
    assert.equal(add.code, 0, `plugin install failed: ${add.stderr.slice(-2000)}`)
    result.install_ms = Math.round(add.ms)
  }
  await writePatch(profile)
  const dump = await dsh(['--profile', 'headless', '--dump-config'])
  assert.equal(dump.code, 0, dump.stderr)
  result.host = { composed_entries: (dump.stdout.match(/^- id: /gm) ?? []).length, plugin_entry: dump.stdout.includes(`- id: ${pluginId}`) }
  const task = async (text, reps = 1, cwd = project) => {
    const runs = []
    for (let i = 0; i < reps; i++) {
      const before = requests.length
      firstRequestAt = null
      const started = performance.now()
      const run = await dsh(['--profile', 'headless', text], cwd)
      runs.push({ code: run.code, wall_ms: Math.round(run.ms), first_request_ms: firstRequestAt ? Math.round(firstRequestAt - started) : null, requests: requests.slice(before).map(r => r.body), stderr: run.stderr })
    }
    return runs
  }
  // Cold-start cost across fresh host processes.
  const startup = await task('Say hello.', Number(values.reps))
  result.runs = startup.map(({ code, wall_ms, first_request_ms, requests: reqs }) => ({ code, wall_ms, first_request_ms, requests_count: reqs.length }))
  result.latency_ms = {
    first_request_p50: percentile(result.runs.map(r => r.first_request_ms), 50),
    first_request_p95: percentile(result.runs.map(r => r.first_request_ms), 95),
    wall_p50: percentile(result.runs.map(r => r.wall_ms), 50),
    wall_p95: percentile(result.runs.map(r => r.wall_ms), 95),
  }
  const startupAllCaptured = startup.every(run => run.requests.length >= 1 && JSON.stringify(run.requests[0]?.messages ?? []).includes('Say hello.'))
  result.checks.all_exit_zero = startup.every(run => run.code === 0)
  result.checks.all_startup_captured_requests = startupAllCaptured
  let anyPluginStderr = startup.some(run => hasPluginStderrError(run.stderr))

  if (!values['no-plugin']) {
    const startupHealthy = result.checks.all_exit_zero && startupAllCaptured && startup.every(run => !hasOutageNotice(run.requests[0]?.messages))
    result.checks.host_plugin_entry = result.host.plugin_entry === true
    const tools = startup[0]?.requests[0]?.tools?.map(tool => tool.function?.name) ?? []
    result.checks.default_tools = startupHealthy && ['project_memory_search', 'project_memory_save', 'project_memory_forget', 'project_memory_status'].every(name => tools.includes(name))
    result.checks.retired_tools_absent = startupHealthy && ['team_start', 'team_wait', 'workflow_status'].every(name => !tools.includes(name))
    result.checks.system_prompt_section = startupHealthy && JSON.stringify(startup[0].requests[0].messages[0] ?? '').includes('Project memory:')

    // Verify fresh no-match silence bound to an in-process healthy search returning `no-match`.
    const [freshNoMatchRun] = await task('Say hello. SEARCH_PROBE::{"query":"Say hello.","include_stale":false}')
    const { entry: freshProbe, toolPayload: freshSearch } = recordProbe('fresh_no_match', freshNoMatchRun, { expectPrompt: 'Say hello.', expectSearch: true })
    result.checks.fresh_no_match_silent = Boolean(
      startupHealthy && freshProbe.ok
      && freshSearch?.status === 'no-match' && freshSearch?.project === project
      && !JSON.stringify(startup[0].requests[0].messages).includes('no matching current records')
      && !JSON.stringify(freshNoMatchRun.requests[0].messages).includes('<dsh_memory>'),
    )

    const [status] = await task('STATUS_PROBE')
    const { entry: statusProbe, toolPayload: parsed } = recordProbe('status', status, { expectPrompt: 'STATUS_PROBE', expectTool: true })
    result.status = parsed && {
      plugin_version: parsed.plugin_version, engine: parsed.engine, runtime: parsed.runtime,
      backend: parsed.backend, read_only: parsed.read_only, capture_task_records: parsed.capture_task_records,
      health: parsed.health, problems: parsed.configuration?.problems ?? null,
    }
    result.checks.status_healthy = Boolean(
      statusProbe.ok && parsed && parsed.engine === 'local' && parsed.backend === values.backend
      && parsed.read_only === false && parsed.capture_task_records === false
      && (parsed.health === 'ok' || parsed.health === 'no-match')
      && Array.isArray(parsed.configuration?.problems) && parsed.configuration.problems.length === 0,
    )

    // Save with evidence file src/app.js in main repo, then recall across restart.
    const [saved] = await task('SAVE_PROBE')
    const { entry: saveProbe, toolPayload: savePayload } = recordProbe('save_main', saved, { expectPrompt: 'SAVE_PROBE', expectTool: true })
    result.checks.save_tool_result = Boolean(saveProbe.ok && savePayload?.key === 'host-acceptance')

    const [recall] = await task('What is the host acceptance kestrel marker? SEARCH_PROBE::{"query":"host acceptance kestrel marker","include_stale":false}')
    const { entry: recallProbe, toolPayload: recallSearch } = recordProbe('restart_recall_main', recall, { expectPrompt: 'kestrel marker', expectSearch: true })
    result.checks.restart_recall = Boolean(
      recallProbe.ok && recallSearch?.status === 'ok' && recallSearch?.records?.[0]?.key === 'host-acceptance'
      && JSON.stringify(recall.requests[0].messages).includes('HOSTMARKER'),
    )

    // Cross-worktree check in real host: worktree shares project identity, sees different src/app.js as `files-changed`!
    const [wtStatus] = await task('STATUS_PROBE', 1, worktree)
    const { entry: wtStatusProbe, toolPayload: wtParsed } = recordProbe('status_worktree', wtStatus, { expectPrompt: 'STATUS_PROBE', expectTool: true })
    result.checks.worktree_shared_project = Boolean(
      wtStatusProbe.ok && wtParsed && wtParsed.project === project && wtParsed.checkout === worktree
      && wtParsed.scope?.source === 'git-worktree'
      && (wtParsed.health === 'ok' || wtParsed.health === 'no-match')
      && Array.isArray(wtParsed.configuration?.problems) && wtParsed.configuration.problems.length === 0,
    )

    // Bind stale exclusion directly to an in-process `include_stale: true` search proving status='ok' + stale='files-changed'.
    const [wtStaleRecall] = await task('What is the host acceptance kestrel marker? SEARCH_PROBE::{"query":"host acceptance kestrel marker","include_stale":true}', 1, worktree)
    const { entry: wtStaleProbe, toolPayload: wtStaleSearch } = recordProbe('worktree_stale_exclusion', wtStaleRecall, { expectPrompt: 'kestrel marker', expectSearch: true })
    result.checks.worktree_stale_evidence_excluded = Boolean(
      wtStaleProbe.ok
      && !JSON.stringify(wtStaleRecall.requests[0].messages).includes('HOSTMARKER')
      && wtStaleSearch?.status === 'ok' && wtStaleSearch?.project === project && wtStaleSearch?.checkout === worktree
      && wtStaleSearch?.records?.some(r => r.key === 'host-acceptance' && r.stale === 'files-changed'),
    )

    const [wtSaved] = await task('SAVE_WT_PROBE', 1, worktree)
    const { entry: wtSaveProbe, toolPayload: wtSavePayload } = recordProbe('save_worktree', wtSaved, { expectPrompt: 'SAVE_WT_PROBE', expectTool: true })
    result.checks.worktree_save = Boolean(wtSaveProbe.ok && wtSavePayload?.key === 'wt-acceptance')

    const [wtRecall] = await task('What is the worktree branch falcon marker? SEARCH_PROBE::{"query":"worktree branch falcon marker","include_stale":false}', 1, worktree)
    const { entry: wtRecallProbe, toolPayload: wtRecallSearch } = recordProbe('recall_worktree_own', wtRecall, { expectPrompt: 'falcon marker', expectSearch: true })
    result.checks.worktree_own_recall = Boolean(
      wtRecallProbe.ok && wtRecallSearch?.status === 'ok' && wtRecallSearch?.records?.[0]?.key === 'wt-acceptance'
      && JSON.stringify(wtRecall.requests[0].messages).includes('WTMARKER'),
    )

    const [mainSeesWtStale] = await task('What is the worktree branch falcon marker? SEARCH_PROBE::{"query":"worktree branch falcon marker","include_stale":true}', 1, project)
    const { entry: mainWtStaleProbe, toolPayload: mainWtStaleSearch } = recordProbe('main_excludes_worktree_evidence', mainSeesWtStale, { expectPrompt: 'falcon marker', expectSearch: true })
    result.checks.main_excludes_worktree_branch_evidence = Boolean(
      mainWtStaleProbe.ok
      && !JSON.stringify(mainSeesWtStale.requests[0].messages).includes('WTMARKER')
      && mainWtStaleSearch?.status === 'ok' && mainWtStaleSearch?.project === project && mainWtStaleSearch?.checkout === project
      && mainWtStaleSearch?.records?.some(r => r.key === 'wt-acceptance' && r.stale === 'files-changed'),
    )

    // Legacy 0.6.x worktree record lifecycle: recall -> migrate update -> old phrase hidden (bound to healthy no-match) -> delete -> restart non-resurrection.
    legacyExpectedRev = await seedLegacyWorktreeRecord(values.backend)
    const [legacyWtRecall] = await task('What is the zeppelin ballast calibration? SEARCH_PROBE::{"query":"zeppelin ballast calibration","include_stale":false}', 1, worktree)
    const { entry: legacyRecallProbe, toolPayload: legacyRecallSearch } = recordProbe('legacy_worktree_recall', legacyWtRecall, { expectPrompt: 'zeppelin ballast calibration', expectSearch: true })
    result.checks.legacy_worktree_upgrade_recall = Boolean(
      legacyRecallProbe.ok && legacyRecallSearch?.status === 'ok' && legacyRecallSearch?.records?.[0]?.key === 'wt-deploy-rule'
      && JSON.stringify(legacyWtRecall.requests[0].messages).includes('LEGACYWTMARKER'),
    )

    const [legacyMigrated] = await task('MIGRATE_LEGACY_WT_PROBE', 1, worktree)
    const { entry: legacyMigrateProbe, toolPayload: migratedParsed } = recordProbe('legacy_worktree_migrate', legacyMigrated, { expectPrompt: 'MIGRATE_LEGACY_WT_PROBE', expectTool: true })
    if (Number.isInteger(migratedParsed?.revision)) migratedExpectedRev = migratedParsed.revision

    const [oldPhraseAfterMigrate] = await task('What is the zeppelin ballast calibration? SEARCH_PROBE::{"query":"zeppelin ballast calibration","include_stale":true}', 1, worktree)
    const { entry: oldPhraseProbe, toolPayload: oldPhraseSearch } = recordProbe('legacy_worktree_old_phrase_hidden', oldPhraseAfterMigrate, { expectPrompt: 'zeppelin ballast calibration', expectSearch: true })
    const [newPhraseAfterMigrate] = await task('What is the modern osprey glider telemetry? SEARCH_PROBE::{"query":"modern osprey glider telemetry","include_stale":false}', 1, worktree)
    const { entry: newPhraseProbe, toolPayload: newPhraseSearch } = recordProbe('legacy_worktree_new_phrase_recalled', newPhraseAfterMigrate, { expectPrompt: 'osprey glider telemetry', expectSearch: true })
    result.checks.legacy_worktree_migrate_blocks_old_phrase = Boolean(
      legacyMigrateProbe.ok && migratedParsed?.key === 'wt-deploy-rule'
      && oldPhraseProbe.ok && oldPhraseSearch?.status === 'no-match' && oldPhraseSearch?.records?.length === 0
      && !JSON.stringify(oldPhraseAfterMigrate.requests[0].messages).includes('LEGACYWTMARKER')
      && newPhraseProbe.ok && newPhraseSearch?.status === 'ok' && newPhraseSearch?.records?.[0]?.key === 'wt-deploy-rule'
      && JSON.stringify(newPhraseAfterMigrate.requests[0].messages).includes('MIGRATEDOSPREY'),
    )

    const [legacyDeleted] = await task('FORGET_MIGRATED_WT_PROBE', 1, worktree)
    const { entry: legacyDeleteProbe, toolPayload: deletedPayload } = recordProbe('legacy_worktree_delete', legacyDeleted, { expectPrompt: 'FORGET_MIGRATED_WT_PROBE', expectTool: true })
    const [afterDeleteOldRestart] = await task('What is the zeppelin ballast calibration? SEARCH_PROBE::{"query":"zeppelin ballast calibration","include_stale":true}', 1, worktree)
    const { entry: afterDeleteOldProbe, toolPayload: afterDeleteOldSearch } = recordProbe('legacy_worktree_deleted_old_no_resurrection', afterDeleteOldRestart, { expectPrompt: 'zeppelin ballast calibration', expectSearch: true })
    const [afterDeleteNewRestart] = await task('What is the modern osprey glider telemetry? SEARCH_PROBE::{"query":"modern osprey glider telemetry","include_stale":true}', 1, worktree)
    const { entry: afterDeleteNewProbe, toolPayload: afterDeleteNewSearch } = recordProbe('legacy_worktree_deleted_new_gone', afterDeleteNewRestart, { expectPrompt: 'osprey glider telemetry', expectSearch: true })
    result.checks.legacy_worktree_delete_prevents_resurrection = Boolean(
      legacyDeleteProbe.ok && deletedPayload?.forgotten === 'wt-deploy-rule'
      && afterDeleteOldProbe.ok && afterDeleteOldSearch?.status === 'no-match' && afterDeleteOldSearch?.records?.length === 0
      && !JSON.stringify(afterDeleteOldRestart.requests[0].messages).includes('LEGACYWTMARKER')
      && afterDeleteNewProbe.ok && afterDeleteNewSearch?.status === 'no-match' && afterDeleteNewSearch?.records?.length === 0
      && !JSON.stringify(afterDeleteNewRestart.requests[0].messages).includes('MIGRATEDOSPREY'),
    )

    // Same-basename repo isolation (client-b/project has identical src/app.js = 'main-branch-v1'):
    // 1. Positive control: save and recall repo B's own record with healthy `status === 'ok'`.
    const [saveOtherB] = await task('SAVE_OTHER_B_PROBE', 1, sameBasenameProject)
    const { entry: saveOtherBProbe, toolPayload: saveOtherBPayload } = recordProbe('same_basename_b_save', saveOtherB, { expectPrompt: 'SAVE_OTHER_B_PROBE', expectTool: true })
    const [recallOtherB] = await task('What is the beta linnet protocol? SEARCH_PROBE::{"query":"beta linnet protocol","include_stale":false}', 1, sameBasenameProject)
    const { entry: recallOtherBProbe, toolPayload: recallOtherBSearch } = recordProbe('same_basename_b_positive_recall', recallOtherB, { expectPrompt: 'beta linnet protocol', expectSearch: true })
    result.checks.same_basename_b_positive_recall = Boolean(
      saveOtherBProbe.ok && saveOtherBPayload?.key === 'beta-linnet-note'
      && recallOtherBProbe.ok && recallOtherBSearch?.status === 'ok'
      && recallOtherBSearch?.project === sameBasenameProject
      && recallOtherBSearch?.records?.[0]?.key === 'beta-linnet-note'
      && JSON.stringify(recallOtherB.requests[0].messages).includes('OTHERREPOB_PAYLOAD'),
    )
    // 2. Negative control: repo B's healthy `include_stale: true` search returns `no-match` for repo A's record.
    const [otherRecall] = await task('What is the host acceptance kestrel marker? SEARCH_PROBE::{"query":"host acceptance kestrel marker","include_stale":true}', 1, sameBasenameProject)
    const { entry: otherProbe, toolPayload: otherSearch } = recordProbe('same_basename_isolation', otherRecall, { expectPrompt: 'kestrel marker', expectSearch: true })
    result.checks.same_basename_isolated = Boolean(
      result.checks.same_basename_b_positive_recall
      && otherProbe.ok
      && otherSearch?.status === 'no-match' && otherSearch?.project === sameBasenameProject && otherSearch?.records?.length === 0
      && !JSON.stringify(otherRecall.requests[0].messages).includes('HOSTMARKER'),
    )

    // Markdown default-off capture check: zero journals written when captureTaskRecords is false.
    if (values.backend === 'markdown') {
      const journals = await readdir(join(vault, 'projects')).then(async dirs => (await Promise.all(dirs.map(dir => readdir(join(vault, 'projects', dir, 'journal')).catch(() => [])))).flat(), () => [])
      result.checks.default_zero_journals = journals.length === 0
    }

    // Storage-layer true read-only zero-write verification in real host (missing DB/state).
    const roDbDir = join(root, 'ro-missing-db')
    const roStateDir = join(root, 'ro-missing-state')
    await writePatch(profile, {
      database: join(roDbDir, 'memory.sqlite'),
      knowledgeRoot: values.backend === 'markdown' ? vault : '',
      stateDir: roStateDir,
      readOnly: true,
      captureTaskRecords: true,
    })
    const [roRun] = await task('What is the host acceptance kestrel marker? SEARCH_PROBE::{"query":"host acceptance kestrel marker","include_stale":false}')
    const { entry: roProbe, toolPayload: roSearch } = recordProbe('readonly_missing_dirs', roRun, { expectPrompt: 'kestrel marker', expectSearch: true })
    const roTools = roRun.requests[0]?.tools?.map(t => t.function?.name) ?? []
    result.checks.readonly_exit_zero = roProbe.ok
    result.checks.readonly_write_tools_hidden = roProbe.ok && !roTools.includes('project_memory_save') && !roTools.includes('project_memory_forget') && roTools.includes('project_memory_search')
    result.checks.readonly_zero_db_dir = roProbe.ok && await stat(roDbDir).then(() => false, err => err.code === 'ENOENT')
    result.checks.readonly_zero_state_dir = roProbe.ok && await stat(roStateDir).then(() => false, err => err.code === 'ENOENT')
    if (values.backend === 'markdown') {
      result.checks.readonly_markdown_still_recalls = Boolean(
        roProbe.ok && roSearch?.status === 'ok' && roSearch?.diagnostics?.read_only === true
        && JSON.stringify(roRun.requests[0].messages).includes('HOSTMARKER'),
      )
    } else {
      assert.equal(roSearch?.status, 'no-match')
      assert.equal(roSearch?.diagnostics?.read_only, true)
      assert.equal(roSearch?.diagnostics?.database_exists, false)
      const dbHashBefore = await sha256File(defaultDbPath)
      await writePatch(profile, {
        database: defaultDbPath,
        knowledgeRoot: '',
        stateDir: roStateDir,
        readOnly: true,
        captureTaskRecords: true,
      })
      const [roExistingRun] = await task('What is the host acceptance kestrel marker? SEARCH_PROBE::{"query":"host acceptance kestrel marker","include_stale":false}')
      const { entry: roExistingProbe, toolPayload: roExistingSearch } = recordProbe('readonly_existing_sqlite', roExistingRun, { expectPrompt: 'kestrel marker', expectSearch: true })
      const dbHashAfter = await sha256File(defaultDbPath)
      result.checks.readonly_existing_db_still_recalls = Boolean(
        roExistingProbe.ok && roExistingSearch?.status === 'ok' && roExistingSearch?.diagnostics?.read_only === true
        && JSON.stringify(roExistingRun.requests[0].messages).includes('HOSTMARKER'),
      )
      result.checks.readonly_existing_db_bytes_unchanged = roExistingProbe.ok && dbHashAfter === dbHashBefore
    }

    const probeEntries = Object.values(result.probes)
    result.checks.all_probes_exit_zero = probeEntries.length > 0 && probeEntries.every(p => p.exit_zero)
    result.checks.all_probes_captured_requests = probeEntries.length > 0 && probeEntries.every(p => p.captured_requests && p.prompt_reached_model && p.no_outage_notice && p.tool_roundtrip)
    if (probeEntries.some(p => !p.no_plugin_stderr)) anyPluginStderr = true
  }
  result.checks.stderr_mentions_plugin_error = anyPluginStderr

  // Strictly evaluate EVERY expected check and reject any undeclared check.
  const failed = []
  for (const [key, expected] of Object.entries(expectedChecks)) {
    if (result.checks[key] !== expected) failed.push(`${key}: expected ${expected}, got ${result.checks[key]}`)
  }
  for (const key of Object.keys(result.checks)) {
    if (!Object.hasOwn(expectedChecks, key)) failed.push(`unexpected_check_key: ${key}`)
  }
  result.failed_checks = failed
  result.passed = failed.length === 0
} catch (error) {
  fatalError = error
  result.error = String(error?.stack ?? error)
  result.failed_checks.push(`fatal: ${error?.message ?? error}`)
  result.passed = false
} finally {
  server.close()
  if (values.keep) await writeFile(join(root, 'requests.json'), JSON.stringify(requests.map(r => r.body), null, 1))
  if (!values.keep) await rm(root, { recursive: true, force: true })
}

const output = JSON.stringify(result, null, 2) + '\n'
if (values.out) {
  const outPath = resolve(values.out)
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, output, 'utf8')
}
process.stdout.write(output)
if (!result.passed || fatalError) {
  process.stderr.write(`Host acceptance FAILED: ${result.failed_checks.join('; ')}\n`)
  process.exitCode = 1
}
