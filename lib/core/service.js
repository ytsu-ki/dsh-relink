// Host-independent LocalEngine (MemoryService): routes a project to its canonical store,
// applies one search/save/forget/recordTurn contract, enforces the unified write gate,
// separates "keep legacy 0.5.x/0.6.x worktree copy for rollback" from "searchable in 0.7"
// via persistent tombstones + primary-key masking, and fingerprints evidence against the
// active checkout directory.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { delay, SerialQueue } from './async.js'
import { prepareQuery, rank, assess } from './relevance.js'
import { validateSave, validateForget, fingerprint, staleness } from './records.js'
import { ScannerError } from './secrets.js'
import { MemoryUnavailable } from './errors.js'
import { normalizeScope } from './scope.js'
import { MemoryEngine, assertWriteAllowed, isOptedIn, screenOutbound } from './engine.js'

export const STATUS = Object.freeze({ ok: 'ok', noMatch: 'no-match', degraded: 'degraded', withheld: 'withheld', unavailable: 'unavailable' })
const errorCode = error => /^[A-Z0-9_]+$/.test(String(error?.code ?? '')) ? error.code : error?.name === 'Error' ? 'UNEXPECTED' : String(error?.name ?? 'UNEXPECTED')
const digest = value => createHash('sha256').update(value).digest('hex')
const LOCK_STALE_MS = 30_000

const pidAlive = pid => {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' }
}

/** Small cross-process lock kept inside lib/core so lib/core stays independent of lib/stores. */
async function withStateLock(lockPath, operation, { signal, waitMs = 10_000 } = {}) {
  const started = Date.now()
  let handle
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try { handle = await open(lockPath, 'wx', 0o600); break }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      let holder = null
      try { holder = JSON.parse(await readFile(lockPath, 'utf8')) } catch { /* partial or gone */ }
      const info = await stat(lockPath).catch(() => null)
      const abandoned = info && (Date.now() - info.mtimeMs > LOCK_STALE_MS || (Number.isSafeInteger(holder?.pid) && holder.pid !== process.pid && !pidAlive(holder.pid)))
      if (abandoned) { await unlink(lockPath).catch(() => {}); continue }
      if (Date.now() - started > waitMs) throw Object.assign(new Error('Legacy worktree state lock timed out'), { code: 'STATE_LOCKED' })
      await delay(Math.min(100, 10 * 2 ** Math.min(attempt, 4)), signal)
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
    await handle.close(); handle = null
    return await operation()
  } finally {
    await handle?.close().catch(() => {})
    await unlink(lockPath).catch(() => {})
  }
}

function mergeDocs(primaryDocs, primarySource, legacyDocs, legacySource) {
  const seen = new Set()
  const merged = []
  for (const doc of primaryDocs) {
    seen.add(doc.key)
    merged.push({ ...doc, _source: primarySource })
  }
  for (const doc of legacyDocs) {
    if (seen.has(doc.key)) continue
    seen.add(doc.key)
    merged.push({ ...doc, _source: legacySource })
  }
  return merged
}

export class MemoryService extends MemoryEngine {
  /**
   * sqlite / markdown: factories for the canonical stores, called on first use.
   * sqliteReadOnly: optional read-only SQLite factory used for zero-write legacy worktree probes.
   * stateDir: plugin state directory holding persistent legacy-worktree supersession tombstones.
   * markdownProject: the only project routed to Markdown ('' routes every project).
   */
  constructor({
    ttlDays = 30,
    scanner,
    sqlite,
    sqliteReadOnly = null,
    markdown = null,
    markdownProject = '',
    stateDir = '',
    configurationError = null,
    readOnly = false,
    captureTaskRecords = false,
    optInOnly = false,
    optInPaths = [],
    onDeletePhase = null,
  }) {
    super('local')
    Object.assign(this, {
      ttlDays, scanner, sqliteFactory: sqlite, sqliteReadOnlyFactory: sqliteReadOnly, markdownFactory: markdown,
      markdownProject, stateDir: typeof stateDir === 'string' ? stateDir : '', configurationError,
      readOnly: Boolean(readOnly), captureTaskRecords: Boolean(captureTaskRecords),
      optInOnly: Boolean(optInOnly), optInPaths: Array.isArray(optInPaths) ? optInPaths : [],
      onDeletePhase: typeof onDeletePhase === 'function' ? onDeletePhase : null,
    })
    this.stores = {}
    this.tombstoneWrites = new SerialQueue()
  }

  policy() {
    return {
      readOnly: this.readOnly,
      captureTaskRecords: this.captureTaskRecords,
      optInOnly: this.optInOnly,
      optInPaths: this.optInPaths,
    }
  }

  usesMarkdown(scopeOrProject) {
    if (!this.markdownFactory) return false
    if (!this.markdownProject) return true
    if (typeof scopeOrProject === 'string') return scopeOrProject === this.markdownProject
    const project = scopeOrProject?.project
    const checkout = scopeOrProject?.checkoutDir
    return project === this.markdownProject || (Boolean(checkout) && checkout === this.markdownProject)
  }

  storeByKind(kind) {
    if (this.configurationError) throw new MemoryUnavailable(`Project memory configuration is invalid: ${this.configurationError}`, 'CONFIGURATION_ERROR')
    if (!this.stores[kind]) {
      try { this.stores[kind] = (kind === 'markdown' ? this.markdownFactory : this.sqliteFactory)() }
      catch (error) {
        if (error instanceof MemoryUnavailable) throw error
        throw new MemoryUnavailable(`Project memory store cannot be opened (${errorCode(error)})`, kind === 'markdown' ? 'VAULT_UNAVAILABLE' : 'DATABASE_UNAVAILABLE')
      }
    }
    return this.stores[kind]
  }

  readOnlySqliteStore() {
    if (this.stores.sqlite) return this.stores.sqlite
    if (!this.sqliteReadOnlyFactory) return null
    if (!this.stores.sqliteReadOnly) {
      try { this.stores.sqliteReadOnly = this.sqliteReadOnlyFactory() }
      catch { return null }
    }
    return this.stores.sqliteReadOnly
  }

  storeFor(scopeOrProject) {
    return this.storeByKind(this.usesMarkdown(scopeOrProject) ? 'markdown' : 'sqlite')
  }

  /**
   * Resolve the persistent tombstone file path for `primaryProject`. Never creates directories.
   * Keeps SQLite schema (user_version 1) and Markdown vault notes untouched for rollback.
   */
  tombstonePath(primaryProject) {
    const root = this.stateDir
      || this.stores.markdown?.stateDir
      || (this.stores.sqlite?.path ? resolve(dirname(this.stores.sqlite.path), '.dsh-relink-state') : '')
      || (this.stores.sqliteReadOnly?.path ? resolve(dirname(this.stores.sqliteReadOnly.path), '.dsh-relink-state') : '')
    if (!root || !primaryProject) return ''
    return resolve(root, 'legacy-worktree', `${digest(primaryProject).slice(0, 32)}.json`)
  }

  /**
   * Read-only tombstone inspection: ENOENT is healthy empty; any read/parse/schema error fails
   * closed (`ok: false`) so callers never fall back to resurfacing suppressed legacy copies.
   */
  async readTombstoneState(primaryProject) {
    const file = this.tombstonePath(primaryProject)
    if (!file) return { ok: true, missing: true, superseded: {} }
    let raw
    try { raw = await readFile(file, 'utf8') }
    catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, missing: true, superseded: {} }
      return { ok: false, code: error?.code || 'LEGACY_STATE_UNREADABLE' }
    }
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.superseded || typeof parsed.superseded !== 'object' || Array.isArray(parsed.superseded)) {
        return { ok: false, code: 'LEGACY_STATE_CORRUPT' }
      }
      for (const value of Object.values(parsed.superseded)) {
        if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
          return { ok: false, code: 'LEGACY_STATE_CORRUPT' }
        }
      }
      return { ok: true, missing: false, superseded: parsed.superseded }
    } catch {
      return { ok: false, code: 'LEGACY_STATE_CORRUPT' }
    }
  }

  /** Read-only tombstone lookup: zero directory or file creation when absent; fail-closed on error. */
  async supersededLegacyKeys(primaryProject, legacyProject) {
    const state = await this.readTombstoneState(primaryProject)
    if (!state.ok) return { ok: false, code: state.code, keys: null }
    const keys = new Set()
    for (const bucket of ['*', legacyProject]) {
      const list = state.superseded[bucket]
      if (Array.isArray(list)) for (const k of list) keys.add(k)
    }
    return { ok: true, keys }
  }

  /** Persist a tombstone separating "keep rollback copy" from "searchable in 0.7". Never overwrites corrupt state. */
  async markLegacySuperseded(primaryProject, bucket, key, signal) {
    if (this.readOnly) return
    const file = this.tombstonePath(primaryProject)
    if (!file) return
    return this.tombstoneWrites.run(file, async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const lockPath = `${file}.lock`
      return withStateLock(lockPath, async () => {
        signal?.throwIfAborted()
        let data = { version: 1, project: primaryProject, superseded: {} }
        let raw = null
        try { raw = await readFile(file, 'utf8') }
        catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new MemoryUnavailable('Legacy worktree tombstone state is unreadable', 'LEGACY_STATE_UNREADABLE')
          }
        }
        if (raw !== null) {
          let parsed
          try { parsed = JSON.parse(raw) }
          catch { throw new MemoryUnavailable('Legacy worktree tombstone state is corrupt', 'LEGACY_STATE_UNREADABLE') }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.superseded || typeof parsed.superseded !== 'object' || Array.isArray(parsed.superseded)) {
            throw new MemoryUnavailable('Legacy worktree tombstone state is corrupt', 'LEGACY_STATE_UNREADABLE')
          }
          for (const value of Object.values(parsed.superseded)) {
            if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
              throw new MemoryUnavailable('Legacy worktree tombstone state is corrupt', 'LEGACY_STATE_UNREADABLE')
            }
          }
          data = { version: 1, project: primaryProject, superseded: parsed.superseded }
        }
        const existing = Array.isArray(data.superseded[bucket]) ? data.superseded[bucket] : []
        if (existing.includes(key)) return
        data.superseded[bucket] = [...existing, key].sort()
        const temp = `${file}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
          await rename(temp, file)
        } finally {
          await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
        }
      }, { signal })
    })
  }

  /**
   * Zero-write probe for records created by 0.5.x/0.6.x under a linked worktree's checkout path.
   * Returns `{ store, project }` only when legacy records actually exist for `scope.checkoutDir`.
   */
  async legacyStoreForRead(scope, primaryStore) {
    if (!scope.checkoutDir || scope.checkoutDir === scope.project) return null
    const legacyProject = scope.checkoutDir
    const legacyUsesMd = this.usesMarkdown(legacyProject)
    if (legacyUsesMd) {
      let candidate
      try { candidate = primaryStore.kind === 'markdown' ? primaryStore : this.storeByKind('markdown') }
      catch { return null }
      if (typeof candidate.hasProject === 'function' && !(await candidate.hasProject(legacyProject))) return null
      return { store: candidate, project: legacyProject }
    }
    const candidate = primaryStore.kind === 'sqlite' ? primaryStore : this.readOnlySqliteStore()
    if (!candidate) return null
    if (typeof candidate.hasProject === 'function' && !(await candidate.hasProject(legacyProject))) return null
    return { store: candidate, project: legacyProject }
  }

  /** Screen outbound plugin payloads through the configured scanner. Fails closed. */
  async sanitizeOutbound(payload, signal) {
    return screenOutbound(this.scanner, payload, signal)
  }

  /**
   * Search one project. Never throws for store, remote-host or scanner failures: the result
   * reports why memory is missing so an empty result is only `no-match` when stores are healthy.
   */
  async search(scopeOrProject, query, { limit = 3, includeStale = false, maxTaskRecords = Infinity, signal } = {}) {
    if (typeof query !== 'string' || query.length > 4000) throw new Error('query must be at most 4000 characters')
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error('limit must be 1-10')
    try {
      const scope = normalizeScope(scopeOrProject)
      if (scope.remote) {
        return {
          status: STATUS.unavailable,
          records: [],
          diagnostics: { code: 'REMOTE_HOST_UNSUPPORTED', host: scope.host, reason: 'remote execution host memory is disabled; local paths are not accessed' },
        }
      }
      if (this.configurationError) {
        throw new MemoryUnavailable(`Project memory configuration is invalid: ${this.configurationError}`, 'CONFIGURATION_ERROR')
      }
      if (this.optInOnly && !isOptedIn(scope, this.policy())) {
        return { status: STATUS.noMatch, records: [], diagnostics: { backend: 'none', opted_in: false, read_only: this.readOnly } }
      }
      // Check configured scanner startup BEFORE opening any store so unavailable scanners never touch storage.
      await this.scanner.policy(signal)
      const primaryStore = this.storeFor(scope)
      const legacySource = await this.legacyStoreForRead(scope, primaryStore)
      const prepared = prepareQuery(query)
      const primarySrc = { store: primaryStore, project: scope.project, legacy: false }
      const legacySrc = legacySource ? { store: legacySource.store, project: legacySource.project, legacy: true } : null
      let ordered, stats, diagnostics
      if (!legacySrc) {
        if (prepared.empty) ({ docs: ordered, diagnostics } = await primaryStore.recent(scope.project, 30, { signal }))
        else {
          const found = await primaryStore.candidates(scope.project, prepared, { signal })
          ;({ stats, diagnostics } = found)
          ordered = rank(found.docs, prepared, stats).map(entry => entry.doc)
        }
      } else {
        // Mask every key present in primary (regardless of current query match or staleness) AND
        // every key tombstoned after migration/deletion so legacy rollback copies can never resurrect.
        // If the tombstone file is unreadable or corrupt, fail closed: skip legacy fallback completely
        // and report degraded state instead of exposing potentially deleted legacy copies.
        const tombstone = await this.supersededLegacyKeys(scope.project, legacySrc.project)
        if (!tombstone.ok) {
          if (prepared.empty) ({ docs: ordered, diagnostics } = await primaryStore.recent(scope.project, 30, { signal }))
          else {
            const found = await primaryStore.candidates(scope.project, prepared, { signal })
            ;({ stats, diagnostics } = found)
            ordered = rank(found.docs, prepared, stats).map(entry => entry.doc)
          }
          diagnostics = { ...(diagnostics ?? {}), degraded: diagnostics?.degraded ?? 'legacy-worktree-state-unreadable' }
        } else {
          const primaryKeys = typeof primaryStore.keysOf === 'function' ? await primaryStore.keysOf(scope.project, { signal }) : new Set()
          const maskedKeys = new Set([...tombstone.keys, ...primaryKeys])
          if (prepared.empty) {
            const primary = await primaryStore.recent(scope.project, 30, { signal })
            const legacy = await legacySrc.store.recent(legacySrc.project, 30, { signal })
            const visibleLegacy = legacy.docs.filter(doc => !maskedKeys.has(doc.key))
            ordered = mergeDocs(primary.docs, primarySrc, visibleLegacy, legacySrc)
              .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.key).localeCompare(String(b.key)))
            diagnostics = {
              degraded: primary.diagnostics?.degraded ?? legacy.diagnostics?.degraded ?? null,
              database_exists: primary.diagnostics?.database_exists ?? legacy.diagnostics?.database_exists,
              unstable: (primary.diagnostics?.unstable ?? 0) + (legacy.diagnostics?.unstable ?? 0),
              invalid: (primary.diagnostics?.invalid ?? 0) + (legacy.diagnostics?.invalid ?? 0),
            }
          } else {
            const primary = await primaryStore.candidates(scope.project, prepared, { signal })
            const legacy = await legacySrc.store.candidates(legacySrc.project, prepared, { signal })
            const visibleLegacy = legacy.docs.filter(doc => !maskedKeys.has(doc.key))
            if (visibleLegacy.length === 0) {
              stats = primary.stats
              ordered = rank(primary.docs.map(doc => ({ ...doc, _source: primarySrc })), prepared, stats).map(entry => entry.doc)
            } else {
              const df = new Map(prepared.terms.map(term => [term, (primary.stats?.df?.get(term) ?? 0) + (legacy.stats?.df?.get(term) ?? 0)]))
              stats = { total: (primary.stats?.total ?? 0) + (legacy.stats?.total ?? 0), df }
              const merged = mergeDocs(primary.docs, primarySrc, visibleLegacy, legacySrc)
              ordered = rank(merged, prepared, stats).map(entry => entry.doc)
            }
            diagnostics = {
              degraded: primary.diagnostics?.degraded ?? legacy.diagnostics?.degraded ?? null,
              database_exists: primary.diagnostics?.database_exists ?? legacy.diagnostics?.database_exists,
              unstable: (primary.diagnostics?.unstable ?? 0) + (legacy.diagnostics?.unstable ?? 0),
              invalid: (primary.diagnostics?.invalid ?? 0) + (legacy.diagnostics?.invalid ?? 0),
            }
          }
        }
      }
      const records = []
      let history = 0
      let legacyMatches = 0
      for (const doc of ordered) {
        if (records.length >= limit) break
        signal?.throwIfAborted()
        const src = doc._source ?? primarySrc
        const loaded = await src.store.load(src.project, doc, { signal })
        if (!loaded) continue
        // The catalog may predate an edit; the reread content must still be relevant.
        if (!prepared.empty && !assess(loaded.doc, prepared, stats).relevant) continue
        // Fingerprint against the active checkout directory so worktrees never validate against another branch.
        const stale = await staleness(loaded.record, scope.checkoutDir, { ttlDays: this.ttlDays })
        if (stale && !includeStale) continue
        if (loaded.record.status !== 'verified' && history++ >= maxTaskRecords) continue
        if (src.legacy) legacyMatches++
        records.push({ ...loaded.record, stale })
      }
      const clean = records.length ? await this.scanner.sanitizeObject(records, signal) : []
      const degraded = diagnostics?.degraded ?? null
      return {
        status: degraded ? STATUS.degraded : clean.length ? STATUS.ok : STATUS.noMatch,
        records: clean,
        diagnostics: {
          backend: primaryStore.kind,
          ...(this.readOnly ? { read_only: true } : {}),
          ...(diagnostics?.database_exists === false ? { database_exists: false } : {}),
          ...(degraded ? { degraded } : {}),
          ...(diagnostics?.unstable ? { unstable_notes: diagnostics.unstable } : {}),
          ...(diagnostics?.invalid ? { invalid_notes: diagnostics.invalid } : {}),
          ...(legacyMatches ? {
            legacy_worktree_records: legacyMatches,
            legacy_worktree_project: legacySrc.project,
            legacy_worktree_backend: legacySrc.store.kind,
          } : {}),
        },
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      if (error instanceof ScannerError) return { status: STATUS.withheld, records: [], diagnostics: { code: error.code, reason: 'configured secret scanner failed; memory withheld' } }
      if (error instanceof MemoryUnavailable) return { status: STATUS.unavailable, records: [], diagnostics: { code: error.code, reason: error.message } }
      return { status: STATUS.unavailable, records: [], diagnostics: { code: errorCode(error), reason: 'project memory store failed' } }
    }
  }

  async save(scopeOrProject, args, sourceSession, signal, actor = null) {
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor: actor ?? { sessionId: sourceSession, origin: 'user', delegationDepth: 0 }, policy: this.policy(), kind: 'save', configurationError: this.configurationError })
    const input = validateSave(args)
    // Screen BEFORE opening or touching any store so scanner startup/runtime failures perform zero store access.
    const clean = await this.scanner.sanitizeObject({ title: input.title, summary: input.summary, evidence: input.evidence }, signal)
    const files = await Promise.all(input.files.map(file => fingerprint(scope.checkoutDir, file)))
    signal?.throwIfAborted()
    const store = this.storeFor(scope)
    try {
      const saved = await store.save(scope.project, { ...input, ...clean }, files, sourceSession, signal)
      if (scope.checkoutDir && scope.checkoutDir !== scope.project) {
        const legacySource = await this.legacyStoreForRead(scope, store)
        if (legacySource && typeof legacySource.store.revisionOfKey === 'function') {
          const legacyRev = await legacySource.store.revisionOfKey(legacySource.project, input.key)
          if (legacyRev > 0) await this.markLegacySuperseded(scope.project, legacySource.project, input.key, signal)
        }
      }
      return saved
    } catch (error) {
      if (error?.code !== 'REVISION_CONFLICT' || !input.expected || !scope.checkoutDir || scope.checkoutDir === scope.project) throw error
      const primaryRev = typeof store.revisionOfKey === 'function' ? await store.revisionOfKey(scope.project, input.key) : -1
      if (primaryRev !== 0) throw error
      const legacySource = await this.legacyStoreForRead(scope, store)
      if (!legacySource || typeof legacySource.store.revisionOfKey !== 'function') throw error
      const tombstone = await this.supersededLegacyKeys(scope.project, legacySource.project)
      if (!tombstone.ok) throw new MemoryUnavailable('Legacy worktree tombstone state is unreadable or corrupt', 'LEGACY_STATE_UNREADABLE')
      if (tombstone.keys.has(input.key)) throw error
      const legacyRev = await legacySource.store.revisionOfKey(legacySource.project, input.key)
      if (legacyRev !== input.expected) throw error
      const migrated = await store.save(scope.project, { ...input, ...clean, expected: 0 }, files, sourceSession, signal)
      // Keep the legacy copy untouched on disk for 0.6 rollback, but tombstone it permanently for 0.7 search.
      await this.markLegacySuperseded(scope.project, legacySource.project, input.key, signal)
      return migrated
    }
  }

  async forget(scopeOrProject, key, revision, signal, actor = null) {
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor, policy: this.policy(), kind: 'forget', configurationError: this.configurationError })
    validateForget(key, revision)
    // Fail closed (both startup and runtime execution failures) BEFORE opening any store.
    await this.scanner.sanitize(key, signal, false)
    const store = this.storeFor(scope)
    const primaryRev = typeof store.revisionOfKey === 'function' ? await store.revisionOfKey(scope.project, key) : null

    // Write-ahead tombstone BEFORE deleting the primary record: if killed between the two steps,
    // legacy copies across all worktrees are already suppressed and retrying forget() recovers cleanly.
    if (primaryRev === null || primaryRev > 0) {
      if (primaryRev !== null && primaryRev !== revision) {
        throw Object.assign(new Error('Memory missing or revision changed; search it again'), { code: 'REVISION_CONFLICT' })
      }
      await this.markLegacySuperseded(scope.project, '*', key, signal)
      if (this.onDeletePhase) await this.onDeletePhase('after-tombstone-before-forget', { project: scope.project, key })
      const removed = await store.forget(scope.project, key, revision, signal)
      if (this.onDeletePhase) await this.onDeletePhase('after-forget', { project: scope.project, key })
      return removed
    }

    // Not in primary (primaryRev === 0): check non-tombstoned legacy worktree record.
    if (!scope.checkoutDir || scope.checkoutDir === scope.project) {
      return store.forget(scope.project, key, revision, signal)
    }
    const legacySource = await this.legacyStoreForRead(scope, store)
    if (!legacySource) return store.forget(scope.project, key, revision, signal)
    const tombstone = await this.supersededLegacyKeys(scope.project, legacySource.project)
    if (!tombstone.ok) {
      throw new MemoryUnavailable('Legacy worktree tombstone state is unreadable or corrupt', 'LEGACY_STATE_UNREADABLE')
    }
    if (tombstone.keys.has(key)) return store.forget(scope.project, key, revision, signal)
    const legacyRev = typeof legacySource.store.revisionOfKey === 'function'
      ? await legacySource.store.revisionOfKey(legacySource.project, key)
      : null
    if (legacyRev !== null && legacyRev !== revision) {
      throw Object.assign(new Error('Memory missing or revision changed; search it again'), { code: 'REVISION_CONFLICT' })
    }
    await this.markLegacySuperseded(scope.project, legacySource.project, key, signal)
    if (this.onDeletePhase) await this.onDeletePhase('after-tombstone-before-forget', { project: legacySource.project, key, legacy: true })
    const legacyWritable = legacySource.store.readOnly ? this.storeByKind(legacySource.store.kind) : legacySource.store
    const removed = await legacyWritable.forget(legacySource.project, key, revision, signal)
    if (this.onDeletePhase) await this.onDeletePhase('after-forget', { project: legacySource.project, key, legacy: true })
    return removed
  }

  /**
   * Archive one completed turn through the unified write gate. Used by both live turn/end
   * listeners and crash/orphan replay paths so dedupe and permission rules stay identical.
   */
  async recordTurn(scopeOrProject, turn, { signal, actor = null } = {}) {
    if (!turn) return { created: false, skipped: true, reason: 'empty-turn' }
    if (!this.captureTaskRecords) return { created: false, skipped: true, reason: 'capture-disabled' }
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({
      scope,
      actor: actor ?? { sessionId: turn.sessionId ?? '', origin: 'user', delegationDepth: 0 },
      policy: this.policy(),
      kind: 'journal',
      configurationError: this.configurationError,
    })
    if (!this.usesMarkdown(scope)) return { created: false, skipped: true, reason: 'sqlite-no-journal' }
    // Screen BEFORE opening or touching store directories so scanner startup/runtime failures stay fail-closed.
    const screened = await this.scanner.sanitizeObject({ prompt: turn.prompt, reply: turn.reply }, signal)
    const store = this.storeFor(scope)
    return store.writeJournal(scope.project, {
      ...turn,
      ...screened,
      checkoutDir: turn.checkoutDir ?? scope.checkoutDir,
      host: turn.host ?? scope.host,
    }, signal)
  }

  async close() {
    await this.tombstoneWrites.drain()
    const stores = Object.values(this.stores)
    this.stores = {}
    await Promise.allSettled(stores.map(store => store.close()))
  }
}

export const LocalEngine = MemoryService
