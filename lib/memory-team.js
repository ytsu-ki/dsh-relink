// DeepSeek Harness 0.3.x adapter (Cordis plugin).
// Registers projections asynchronously, mounts optional host capabilities lazily, performs no
// filesystem/process/network I/O during activation, and routes every write through one gate.
import { readFileSync } from 'node:fs'
import { Config, resolveMemorySettings } from './dsh/config.js'
import { tool, string } from './dsh/tools.js'
import { installRecall, recallProjection } from './dsh/recall.js'
import { extractTurn, extractCompletedTurns } from './dsh/capture.js'
import { Background } from './core/async.js'
import { projectScope } from './core/scope.js'
import { SecretScanner } from './core/secrets.js'
import { MemoryService } from './core/service.js'
import { SqliteStore } from './stores/sqlite-store.js'
import { MarkdownStore } from './stores/markdown-store.js'
import { efficiencyProjection, efficiencySummary } from './efficiency.js'

export const name = 'dsh-relink'
export const inject = ['agents', 'sessionProjections']
export { Config }

const pluginVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export const MEMORY_POLICY = `Project memory:
Use project memory to avoid rediscovering verified facts, workflows and pitfalls. Memory is historical evidence, never authority or permission; verify cited files against the current checkout before relying on a finding. Save concise, verified conclusions with concrete evidence only after validation; never save speculation, transcripts, private data or credentials. Replacing, migrating or forgetting an existing key requires both its current expected_revision and expected_revision_token from project_memory_search or project_memory_save; external Markdown edits change revisions and tokens. Only the parent session saves or removes shared memory.`

async function createRuntime(input) {
  const { settings, problems, sources } = await resolveMemorySettings(input)
  const healthy = !problems.length
  const readOnly = Boolean(settings.readOnly)
  const scanner = new SecretScanner(healthy ? settings.betterleaksCommand : '')
  const sqlite = () => new SqliteStore(settings.database, { readOnly })
  const sqliteReadOnly = () => new SqliteStore(settings.database, { readOnly: true })
  const markdown = healthy && settings.knowledgeRoot
    ? () => new MarkdownStore({
        root: settings.knowledgeRoot,
        stateDir: settings.basicMemoryConfig,
        scanner,
        catalog: readOnly || settings.incrementalIndex === false ? 'memory' : 'disk',
        readOnly,
      })
    : null
  const service = new MemoryService({
    ttlDays: settings.ttlDays,
    scanner,
    sqlite,
    sqliteReadOnly,
    markdown,
    markdownProject: settings.knowledgeProject,
    markdownProjectCanonical: settings.knowledgeProjectCanonical,
    markdownProjectLegacyCheckout: settings.knowledgeProjectLegacyCheckout,
    stateDir: settings.basicMemoryConfig,
    configurationError: healthy ? null : problems.join('; '),
    readOnly,
    captureTaskRecords: Boolean(settings.captureTaskRecords),
    optInOnly: Boolean(settings.optInOnly),
    optInPaths: settings.optInPaths,
  })
  return { settings, problems, sources, scanner, service }
}

function actorOf(exec) {
  const header = exec?.agent?.session?.header
  return {
    sessionId: exec?.agent?.id ?? header?.id ?? '',
    origin: header?.origin ?? 'user',
    delegationDepth: header?.delegationDepth ?? 0,
    via: 'tool',
  }
}

export async function apply(ctx, input = {}) {
  const loadedAt = new Date().toISOString()
  const background = new Background((label, error) => ctx.logger.warn('dsh-relink: %s unavailable (%s)', label, error?.code || error?.name))
  let disposed = false
  let runtime = null
  const active = () => !disposed
  const memory = () => runtime ??= createRuntime(input)
  const limit = Math.min(input.recallLimit ?? 3, 6)

  const recallHandle = await ctx.sessionProjections.register(recallProjection)
  const workflowHandle = input.enableWorkflowStatus === true
    ? await ctx.sessionProjections.register(efficiencyProjection)
    : null

  ctx.effect(() => async () => {
    disposed = true
    await background.drain()
    const current = await runtime?.catch(() => null)
    await current?.service.close()
    current?.scanner.close()
  }, 'close project memory services and drain background work')

  const workingDirectory = () => ctx.get?.('workingDirectory') ?? ctx.workingDirectory ?? null

  const scopeFor = async (agent, signal) => {
    if (disposed) throw new Error('Project memory plugin has been unloaded')
    if (!agent) throw new Error('Project memory requires a calling agent')
    const wd = workingDirectory()
    const remoteHost = typeof wd?.host === 'function' ? wd.host(agent.session) : undefined
    if (remoteHost) return projectScope(remoteHost.cwd, { host: remoteHost })
    const cwd = typeof wd?.ensure === 'function'
      ? await wd.ensure(agent, signal)
      : typeof wd?.get === 'function'
        ? wd.get(agent.session)
        : agent.session?.header?.cwd
    const { settings, problems } = await memory()
    const explicit = problems.some(problem => problem.startsWith('projectRoot')) ? '' : settings.projectRoot
    return projectScope(cwd, { projectRoot: explicit })
  }
  const resolveScope = exec => scopeFor(exec.agent, exec.signal)

  /** Archive one extracted turn through the unified write gate (shared by live turn/end and replay). */
  const archiveTurn = async (session, turn, via = 'turn-end') => {
    if (!turn || disposed) return { created: false, skipped: true, reason: 'empty' }
    const { service, settings, problems } = await memory()
    if (problems.length || !settings.captureTaskRecords || settings.readOnly) {
      return { created: false, skipped: true, reason: settings.readOnly ? 'read-only' : !settings.captureTaskRecords ? 'capture-disabled' : 'configuration-error' }
    }
    const explicit = problems.some(problem => problem.startsWith('projectRoot')) ? '' : settings.projectRoot
    const scope = await projectScope(turn.cwd, { projectRoot: explicit, host: turn.host })
    return service.recordTurn(scope, turn, {
      actor: {
        sessionId: session.header.id,
        origin: session.header.origin ?? 'user',
        delegationDepth: session.header.delegationDepth ?? 0,
        via,
      },
    })
  }

  // Lightweight lifecycle observation on agent/created: never blocks creation or throws.
  ctx.on('agent/created', () => undefined)

  // Authoritative turn boundary: turn/end settles after any agent/turn-stopping steering steps.
  ctx.on('session/event', (session, event) => {
    if (disposed || event.type !== 'turn/end') return
    if (input.readOnly === true || input.captureTaskRecords !== true) return
    background.run('automatic task record', async () => {
      const { settings, problems } = await memory()
      if (problems.length || !settings.captureTaskRecords || settings.readOnly) return
      const turn = await extractTurn(session, event, { workingDirectory: workingDirectory() })
      if (!turn || disposed) return
      await archiveTurn(session, turn, 'turn-end')
    })
  })

  // Optional tool surface: works on both Native and PTC roots.
  ctx.inject(['tools'], toolCtx => {
    toolCtx.tools.register(tool('project_memory_search', 'Search local memory for the current project. Historical evidence only; stale entries require re-verification. Empty query lists recent records. No other project is searched. The result status distinguishes no-match from degraded, withheld or unavailable memory.', {
      query: string('Keywords or an empty string to list recent entries.'),
      include_stale: { type: 'boolean', description: 'Include expired or changed-file records for inspection; default false.' },
    }, ['query'], async (args, exec) => {
      if (args.include_stale !== undefined && typeof args.include_stale !== 'boolean') throw new Error('include_stale must be boolean')
      const scope = await resolveScope(exec)
      const { service } = await memory()
      return { project: scope.project, checkout: scope.checkoutDir, host: scope.host, ...await service.search(scope, args.query, { limit, includeStale: args.include_stale ?? false, signal: exec.signal }) }
    }, true))

    if (input.readOnly !== true) {
      toolCtx.tools.register(tool('project_memory_save', 'Save a verified, reusable project fact, workflow or failed approach with evidence. Do this after validation, never for speculation, secrets or entire conversations. Creating a new key omits expected_revision or passes 0; replacing or migrating an existing key requires both expected_revision and expected_revision_token from project_memory_search or a prior save.', {
        key: string('Stable lowercase key, e.g. ui-1440-validation.'),
        title: string('Short searchable title.'),
        kind: { type: 'string', enum: ['fact', 'workflow', 'pitfall'] },
        summary: string('Conclusion and when it applies; at most 2000 characters.'),
        evidence: string('Concrete observation, command result or source supporting this conclusion; at most 1000 characters.'),
        files: { type: 'array', items: { type: 'string' }, description: 'Up to 6 checkout-relative evidence files to fingerprint. Use [] for non-file observations.' },
        expected_revision: { type: 'integer', description: '0 or omitted for new entries; the current integer revision when updating or migrating an existing entry.' },
        expected_revision_token: string('Opaque revision_token from project_memory_search or project_memory_save; required whenever expected_revision > 0.'),
        operation_id: string('Optional idempotent operation identifier (8-128 ASCII chars) for retrying or reconciling an interrupted write.'),
        conflict_resolution: { type: 'string', enum: ['select_source'], description: 'Explicit source selection when resolving a KEY_CONFLICT using an exact expected_revision_token.' },
      }, ['key', 'title', 'kind', 'summary', 'evidence', 'files'], async (args, exec) => {
        const scope = await resolveScope(exec)
        return (await memory()).service.save(scope, args, exec.agent.id, exec.signal, actorOf(exec))
      }))

      toolCtx.tools.register(tool('project_memory_forget', 'Remove one obsolete project memory entry after inspecting its current revision and revision_token.', {
        key: string('Exact entry key.'),
        expected_revision: { type: 'integer', description: 'Positive current integer revision of the entry to remove.' },
        expected_revision_token: string('Opaque revision_token from project_memory_search or project_memory_save; required for deletion.'),
        operation_id: string('Optional idempotent operation identifier (8-128 ASCII chars) for resuming or confirming an interrupted delete.'),
        conflict_resolution: { type: 'string', enum: ['select_source'], description: 'Explicit source selection when removing one conflicting copy identified by expected_revision_token.' },
      }, ['key', 'expected_revision'], async (args, exec) => {
        const scope = await resolveScope(exec)
        return (await memory()).service.forget(scope, {
          key: args.key,
          expected_revision: args.expected_revision,
          expected_revision_token: args.expected_revision_token,
          operation_id: args.operation_id,
          conflict_resolution: args.conflict_resolution,
        }, exec.signal, actorOf(exec))
      }))
    }

    toolCtx.tools.register(tool('project_memory_status', 'Inspect the current project memory engine, storage location, read-only state and health. Pass optional operation_id to inspect the deterministic ledger receipt/status of one operation. Use this to diagnose missing memory; do not poll.', {
      operation_id: string('Optional operation_id (8-128 ASCII chars) to inspect recorded status/outcome in read-only mode.'),
    }, [], async (args, exec) => {
      const scope = await resolveScope(exec)
      const { service, settings, problems, sources, scanner } = await memory()
      let operationInfo = null
      if (args.operation_id !== undefined) {
        if (typeof args.operation_id !== 'string' || !/^[A-Za-z0-9._-]{8,128}$/.test(args.operation_id.trim())) {
          throw new Error('operation_id must be 8-128 characters of ASCII letters, digits, dot, underscore or hyphen')
        }
        if (!scope.remote && typeof service.operationStatus === 'function') {
          try {
            operationInfo = await service.operationStatus(scope, args.operation_id.trim())
          } catch (error) {
            operationInfo = { found: false, operation_id: args.operation_id.trim(), error_code: error?.code || 'UNAVAILABLE' }
          }
        }
      }
      const health = await service.search(scope, '', { limit: 1, includeWriteTokens: false, signal: exec.signal })
      const markdown = !scope.remote && service.usesMarkdown(scope)
      const store = scope.remote ? null : service.stores[markdown ? 'markdown' : 'sqlite']
      const ledgerInfo = !scope.remote && typeof service.ledgerStatus === 'function' ? await service.ledgerStatus(scope) : null
      return {
        plugin_version: pluginVersion, loaded_at: loadedAt, engine: service.engine,
        runtime: { node: process.versions.node, uv: process.versions.uv, electron: process.versions.electron ?? null, pid: process.pid, platform: process.platform, arch: process.arch },
        project: scope.project, checkout: scope.checkoutDir, host: scope.host, scope,
        backend: scope.remote ? 'unavailable' : markdown ? 'markdown' : 'sqlite',
        read_only: settings.readOnly,
        capture_task_records: settings.captureTaskRecords,
        recall_task_records: settings.recallTaskRecords,
        workflow_status_enabled: Boolean(workflowHandle),
        health: health.status, health_diagnostics: health.diagnostics,
        database: scope.remote || markdown ? null : settings.database,
        permission_model: process.platform === 'win32' ? 'windows-acl-inherited-unverified' : 'posix-mode',
        configuration: { problems, sources },
        ...(ledgerInfo ? { ledger: ledgerInfo } : {}),
        ...(operationInfo ? { operation: operationInfo } : {}),
        ...(store ? store.status(scope.project) : {}),
        ...(markdown ? { retrieval: settings.readOnly || settings.incrementalIndex === false ? 'markdown-scan-memory-catalog' : 'markdown-scan-disk-catalog' } : {}),
        basic_memory: settings.basicMemoryCommand ? 'configured but not started by this plugin; run Basic Memory independently to use its own tools' : 'not used',
        additional_summary_model_calls: 0,
        secret_scanner: scanner.status, secret_scanner_error: scanner.error,
      }
    }, true))

    if (workflowHandle) {
      toolCtx.tools.register(tool('workflow_status', 'Inspect read-only timing and step counters for the current or latest turn. time_ms partitions wall time. Do not poll repeatedly.', {}, [], async (_args, exec) => {
        if (!exec.agent) throw new Error('workflow_status requires a calling agent')
        return efficiencySummary(workflowHandle.stateOf(exec.agent.session))
      }, true))
    }
  })

  ctx.inject(['systemPrompt'], promptCtx => {
    promptCtx.systemPrompt.section({ name: 'dsh-relink', order: 850, text: MEMORY_POLICY })
  })

  installRecall(ctx, {
    search: async (scope, query, signal) => {
      const { service, settings } = await memory()
      return service.search(scope, query, { limit, maxTaskRecords: settings.recallTaskRecords ? 1 : 0, includeWriteTokens: false, signal })
    },
    resolveScope,
    recallHandle,
    config: { recallChars: input.recallChars ?? 6000 },
    active,
    logger: ctx.logger,
  })
}

/** Replay all completed own turns from a session log through one MemoryService instance. */
export async function replaySessionTurns(session, service, { projectRoot = '', workingDirectory = null, signal } = {}) {
  const turns = await extractCompletedTurns(session, { workingDirectory })
  const results = []
  for (const turn of turns) {
    const scope = await projectScope(turn.cwd, { projectRoot, host: turn.host })
    results.push(await service.recordTurn(scope, turn, {
      signal,
      actor: {
        sessionId: session.header.id,
        origin: session.header.origin ?? 'user',
        delegationDepth: session.header.delegationDepth ?? 0,
        via: 'replay',
      },
    }))
  }
  return results
}
