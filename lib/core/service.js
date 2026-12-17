// Host-independent LocalEngine (MemoryService): routes each canonical repository to one
// writable backend, probes keys precisely across configured backends and Git-verified
// linked worktrees, enforces opaque revision credentials, and fails closed on conflicts,
// occupied slots or unverifiable legacy mutations.
import { lstatSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { prepareQuery, rank, assess } from './relevance.js'
import { validateSave, validateForget, fingerprint, staleness } from './records.js'
import { ScannerError } from './secrets.js'
import { MemoryUnavailable } from './errors.js'
import { normalizeScope } from './scope.js'
import { discoverGitWorktrees, probeGitLayoutSync } from './git-layout.js'
import { MemoryEngine, assertWriteAllowed, isOptedIn, screenOutbound } from './engine.js'
import {
  PRE_LEDGER_EPOCH,
  digestHex,
  decodeRevisionToken,
  encodeRevisionToken,
  legacyGenerationId,
  makeVersionId,
  preLedgerGenerationId,
} from './tokens.js'

export const STATUS = Object.freeze({ ok: 'ok', noMatch: 'no-match', degraded: 'degraded', withheld: 'withheld', unavailable: 'unavailable' })
const errorCode = error => /^[A-Z0-9_]+$/.test(String(error?.code ?? '')) ? error.code : error?.name === 'Error' ? 'UNEXPECTED' : String(error?.name ?? 'UNEXPECTED')

function conflictError(message, code = 'REVISION_CONFLICT', extra = {}) {
  return Object.assign(new Error(message), { code, outcome: 'NOT_APPLIED', ...extra })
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

function parseForgetInvocation(keyOrArgs, revisionOrSignal, tokenOrOptions, maybeSignal, maybeActor) {
  if (keyOrArgs && typeof keyOrArgs === 'object' && !Array.isArray(keyOrArgs)) {
    return {
      key: keyOrArgs.key,
      revision: keyOrArgs.expected_revision ?? keyOrArgs.revision,
      options: {
        expected_revision_token: keyOrArgs.expected_revision_token ?? keyOrArgs.expectedRevisionToken,
        operation_id: keyOrArgs.operation_id ?? keyOrArgs.operationId,
        conflict_resolution: keyOrArgs.conflict_resolution ?? keyOrArgs.conflictResolution,
      },
      signal: revisionOrSignal ?? null,
      actor: tokenOrOptions ?? null,
    }
  }
  let options = {}
  let signal = null
  let actor = null
  if (typeof tokenOrOptions === 'string') {
    options = { expected_revision_token: tokenOrOptions }
    if (maybeSignal && typeof maybeSignal === 'object' && !('aborted' in maybeSignal)) {
      options = { ...options, ...maybeSignal }
      signal = maybeSignal.signal ?? null
      actor = maybeSignal.actor ?? maybeActor ?? null
    } else {
      signal = maybeSignal ?? null
      actor = maybeActor ?? null
    }
  } else if (tokenOrOptions && typeof tokenOrOptions === 'object' && 'aborted' in tokenOrOptions) {
    signal = tokenOrOptions
    actor = maybeSignal ?? null
  } else if (tokenOrOptions && typeof tokenOrOptions === 'object') {
    options = tokenOrOptions
    signal = tokenOrOptions.signal ?? maybeSignal ?? null
    actor = tokenOrOptions.actor ?? maybeActor ?? null
  } else {
    signal = maybeSignal ?? null
    actor = maybeActor ?? null
  }
  return { key: keyOrArgs, revision: revisionOrSignal, options, signal, actor }
}

export class MemoryService extends MemoryEngine {
  /**
   * sqlite / markdown: factories for the canonical stores, called on first use.
   * sqliteReadOnly: optional read-only SQLite factory used for zero-write probes.
   * stateDir: plugin state directory holding tombstones and coordination state.
   * markdownProject: optional path pinning Markdown to one canonical repository ('' routes all).
   */
  constructor({
    ttlDays = 30,
    scanner,
    sqlite,
    sqliteReadOnly = null,
    markdown = null,
    markdownProject = '',
    markdownProjectCanonical = '',
    markdownProjectLegacyCheckout = '',
    stateDir = '',
    configurationError = null,
    readOnly = false,
    captureTaskRecords = false,
    optInOnly = false,
    optInPaths = [],
    onDeletePhase = null,
    onLedgerPhase = null,
  }) {
    super('local')
    Object.assign(this, {
      ttlDays, scanner, sqliteFactory: sqlite, sqliteReadOnlyFactory: sqliteReadOnly, markdownFactory: markdown,
      markdownProject: typeof markdownProject === 'string' ? markdownProject : '',
      markdownProjectCanonical: typeof markdownProjectCanonical === 'string' ? markdownProjectCanonical : '',
      markdownProjectLegacyCheckout: typeof markdownProjectLegacyCheckout === 'string' ? markdownProjectLegacyCheckout : '',
      stateDir: typeof stateDir === 'string' ? stateDir : '',
      configurationError,
      readOnly: Boolean(readOnly), captureTaskRecords: Boolean(captureTaskRecords),
      optInOnly: Boolean(optInOnly), optInPaths: Array.isArray(optInPaths) ? optInPaths : [],
      onDeletePhase: typeof onDeletePhase === 'function' ? onDeletePhase : null,
      onLedgerPhase: typeof onLedgerPhase === 'function' ? onLedgerPhase : null,
    })
    this.stores = {}
    this._routingResolved = null
  }

  policy() {
    return {
      readOnly: this.readOnly,
      captureTaskRecords: this.captureTaskRecords,
      optInOnly: this.optInOnly,
      optInPaths: this.optInPaths,
    }
  }

  /**
   * Resolve configured `markdownProject` to its canonical repository identity (one repo, one
   * writable backend). Preserves any linked worktree checkout as a read-only legacy address.
   * Unresolvable targets fail closed instead of silently degrading to SQLite.
   */
  resolveMarkdownRouting() {
    if (this._routingResolved) return this._routingResolved
    if (!this.markdownFactory || !this.markdownProject) {
      this._routingResolved = { ok: true, canonical: '', legacyCheckout: '' }
      return this._routingResolved
    }
    if (this.markdownProjectCanonical) {
      this._routingResolved = {
        ok: true,
        canonical: this.markdownProjectCanonical,
        legacyCheckout: this.markdownProjectLegacyCheckout || (this.markdownProject !== this.markdownProjectCanonical ? this.markdownProject : ''),
      }
      return this._routingResolved
    }
    try {
      const real = realpathSync(this.markdownProject)
      const info = lstatSync(real)
      if (!info.isDirectory()) {
        this._routingResolved = { ok: false, code: 'ROUTING_UNRESOLVED', reason: 'Configured knowledgeProject is not a directory' }
        return this._routingResolved
      }
      const layout = probeGitLayoutSync(real)
      if (layout.status === 'failed') {
        this._routingResolved = { ok: false, code: 'ROUTING_UNRESOLVED', reason: `Configured knowledgeProject Git layout failed (${layout.reason})` }
        return this._routingResolved
      }
      const canonical = layout.status === 'resolved' ? layout.project : real
      const legacyCheckout = layout.status === 'resolved' && layout.checkoutRoot !== canonical ? layout.checkoutRoot : ''
      this._routingResolved = { ok: true, canonical, legacyCheckout }
      return this._routingResolved
    } catch {
      this._routingResolved = { ok: false, code: 'ROUTING_UNRESOLVED', reason: 'Configured knowledgeProject cannot be resolved reliably' }
      return this._routingResolved
    }
  }

  assertRoutingHealthy() {
    if (this.configurationError) {
      throw new MemoryUnavailable(`Project memory configuration is invalid: ${this.configurationError}`, 'CONFIGURATION_ERROR')
    }
    const routing = this.resolveMarkdownRouting()
    if (!routing.ok) {
      throw new MemoryUnavailable(routing.reason, routing.code)
    }
    return routing
  }

  usesMarkdown(scopeOrProject) {
    if (!this.markdownFactory) return false
    if (!this.markdownProject) return true
    const routing = this.resolveMarkdownRouting()
    if (!routing.ok) throw new MemoryUnavailable(routing.reason, routing.code)
    const project = typeof scopeOrProject === 'string' ? scopeOrProject : scopeOrProject?.project
    return Boolean(project && project === routing.canonical)
  }

  storeByKind(kind) {
    this.assertRoutingHealthy()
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
      this.stores.sqliteReadOnly = this.sqliteReadOnlyFactory()
    }
    return this.stores.sqliteReadOnly
  }

  storeFor(scopeOrProject) {
    return this.storeByKind(this.usesMarkdown(scopeOrProject) ? 'markdown' : 'sqlite')
  }

  /**
   * Resolve the persistent Beta 1 v1 tombstone file path for `primaryProject`. Never creates dirs.
   */
  tombstonePath(primaryProject) {
    const root = this.stateDir
      || this.stores.markdown?.stateDir
      || (this.stores.sqlite?.path ? resolve(dirname(this.stores.sqlite.path), '.dsh-relink-state') : '')
      || (this.stores.sqliteReadOnly?.path ? resolve(dirname(this.stores.sqliteReadOnly.path), '.dsh-relink-state') : '')
    if (!root || !primaryProject) return ''
    return resolve(root, 'legacy-worktree', `${digestHex(primaryProject).slice(0, 32)}.json`)
  }

  /**
   * Read-only v1 tombstone inspection: ENOENT is healthy empty; any read/parse/schema error fails
   * closed (`ok: false`) so callers never fall back to resurfacing suppressed legacy copies.
   */
  async readTombstoneState(primaryProject) {
    const file = this.tombstonePath(primaryProject)
    if (!file) return { ok: true, missing: true, superseded: {} }
    let raw
    try { raw = await readFile(file, 'utf8') }
    catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, missing: true, superseded: {} }
      if (error?.code === 'ENOTDIR') return { ok: true, missing: true, degraded: 'state-dir-not-directory', superseded: {} }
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

  /** Read-only v1 tombstone lookup: zero writes; fail-closed on error. */
  async supersededLegacyKeys(primaryProject, legacyProject) {
    const state = await this.readTombstoneState(primaryProject)
    if (!state.ok) return { ok: false, code: state.code, keys: null }
    const keys = new Set()
    for (const bucket of ['*', legacyProject]) {
      const list = state.superseded[bucket]
      if (Array.isArray(list)) for (const k of list) keys.add(k)
    }
    return { ok: true, keys, rawState: state }
  }

  /** Helper to obtain a zero-write probe handle for a configured backend without mutating disk. */
  probeStoreForBackend(backend, primaryStore) {
    if (primaryStore && primaryStore.kind === backend) return primaryStore
    if (backend === 'markdown') {
      if (!this.markdownFactory) return null
      return this.storeByKind('markdown')
    }
    if (backend === 'sqlite') {
      return this.readOnlySqliteStore()
    }
    return null
  }

  /**
   * Zero-write probe for records created by 0.5.x/0.6.x under a linked worktree's checkout path.
   * Probes both configured backends for `scope.checkoutDir` without swallowing real store errors.
   */
  async legacySourcesForCheckoutRead(scope, primaryStore) {
    if (!scope.checkoutDir || scope.checkoutDir === scope.project) return []
    const legacyProject = scope.checkoutDir
    const found = []
    const backends = primaryStore.kind === 'markdown' ? ['markdown', 'sqlite'] : ['sqlite', 'markdown']
    for (const kind of backends) {
      const store = this.probeStoreForBackend(kind, primaryStore)
      if (!store || typeof store.hasProject !== 'function') continue
      let present = false
      try {
        present = await store.hasProject(legacyProject)
      } catch (error) {
        // Missing vault when SQLite is primary is benign; corrupt/escaped/unreadable propagates.
        if (kind === 'markdown' && primaryStore.kind === 'sqlite' && error?.code === 'VAULT_MISSING') continue
        throw error
      }
      if (present) found.push({ store, project: legacyProject, backend: kind, legacy: true })
    }
    return found
  }

  /**
   * Exact key probing across BOTH configured backends' canonical slots AND all Git-verified
   * linked worktree legacy slots belonging to `scope.project`. Never uses search Top-N and
   * never treats private/corrupt/unreadable/symlink slots as absent.
   */
  async probeKeyAcrossRepo(scope, key, { primaryStore = null, signal = null } = {}) {
    const routing = this.assertRoutingHealthy()
    const primary = primaryStore ?? this.storeFor(scope)
    const primaryBackend = primary.kind
    const otherBackend = primaryBackend === 'markdown' ? 'sqlite' : 'markdown'
    const otherStore = this.probeStoreForBackend(otherBackend, primary)

    const tombstone = await this.readTombstoneState(scope.project)
    if (!tombstone.ok) {
      throw new MemoryUnavailable('Legacy worktree tombstone state is unreadable or corrupt', 'LEGACY_STATE_UNREADABLE')
    }

    const worktreeInfo = await discoverGitWorktrees(scope.project, scope)
    if (worktreeInfo.status === 'failed') {
      throw new MemoryUnavailable(`Unable to verify linked worktrees (${worktreeInfo.reason})`, 'PROJECT_SCOPE_UNAVAILABLE')
    }
    const legacyPaths = new Set(worktreeInfo.worktrees)
    if (routing.legacyCheckout && routing.legacyCheckout !== scope.project && routing.canonical === scope.project) {
      legacyPaths.add(routing.legacyCheckout)
    }

    const inspectSlot = async (store, backend, slotProject, isLegacy) => {
      if (!store) return null
      if (typeof store.inspectKey !== 'function') {
        const rev = typeof store.revisionOfKey === 'function' ? await store.revisionOfKey(slotProject, key) : 0
        if (!rev) return { state: 'absent', backend, project: slotProject, isLegacy }
        return { state: 'present', backend, project: slotProject, key, revision: rev, contentDigest: digestHex(`${backend}:${slotProject}:${key}:${rev}`), isLegacy }
      }
      const res = await store.inspectKey(slotProject, key, { signal })
      return { ...res, backend, project: slotProject, isLegacy }
    }

    const primarySlot = await inspectSlot(primary, primaryBackend, scope.project, false)
    const otherCanonicalSlot = otherStore ? await inspectSlot(otherStore, otherBackend, scope.project, false) : null

    const legacySlots = []
    for (const wtPath of [...legacyPaths].sort()) {
      const inPrimaryBk = await inspectSlot(primary, primaryBackend, wtPath, true)
      if (inPrimaryBk && inPrimaryBk.state !== 'absent') legacySlots.push(inPrimaryBk)
      if (otherStore) {
        const inOtherBk = await inspectSlot(otherStore, otherBackend, wtPath, true)
        if (inOtherBk && inOtherBk.state !== 'absent') legacySlots.push(inOtherBk)
      }
    }

    const isMaskedByV1 = (slotProject) => {
      const star = tombstone.superseded['*']
      const exact = tombstone.superseded[slotProject]
      return (Array.isArray(star) && star.includes(key)) || (Array.isArray(exact) && exact.includes(key))
    }

    const occupied = []
    const unmaskedSources = []
    const maskedLegacy = []

    if (primarySlot.state === 'occupied') occupied.push(primarySlot)
    else if (primarySlot.state === 'present') unmaskedSources.push(primarySlot)

    if (otherCanonicalSlot) {
      if (otherCanonicalSlot.state === 'occupied') occupied.push(otherCanonicalSlot)
      else if (otherCanonicalSlot.state === 'present') unmaskedSources.push(otherCanonicalSlot)
    }

    for (const slot of legacySlots) {
      if (slot.state === 'occupied') {
        if (!isMaskedByV1(slot.project)) occupied.push(slot)
        continue
      }
      if (slot.state === 'present') {
        if (isMaskedByV1(slot.project)) maskedLegacy.push(slot)
        else unmaskedSources.push(slot)
      }
    }

    return {
      primaryBackend,
      primarySlot,
      otherCanonicalSlot,
      legacySlots,
      occupied,
      unmaskedSources,
      maskedLegacy,
      tombstone,
    }
  }

  /** Build opaque revision_token and non-credential version_id for one loaded record. */
  buildRecordCredentials({ canonicalProject, key, backend, slotProject, isLegacy, revision, contentDigest, includeWriteTokens }) {
    const projectDigest = digestHex(canonicalProject)
    const slotDigest = digestHex(slotProject)
    const generation = isLegacy
      ? legacyGenerationId(backend, slotProject, key, contentDigest)
      : preLedgerGenerationId(backend, slotProject, key, contentDigest)
    const fields = {
      storeEpoch: PRE_LEDGER_EPOCH,
      projectDigest,
      key,
      backend,
      slotDigest,
      legacy: isLegacy,
      generation,
      revision,
      contentDigest,
    }
    return {
      version_id: makeVersionId(fields),
      ...(includeWriteTokens ? { revision_token: encodeRevisionToken(fields) } : {}),
    }
  }

  /** Screen outbound plugin payloads through the configured scanner. Fails closed. */
  async sanitizeOutbound(payload, signal) {
    return screenOutbound(this.scanner, payload, signal)
  }

  /**
   * Search one project. Never throws for store, remote-host or scanner failures: the result
   * reports why memory is missing so an empty result is only `no-match` when stores are healthy.
   */
  async search(scopeOrProject, query, { limit = 3, includeStale = false, maxTaskRecords = Infinity, includeWriteTokens = true, signal } = {}) {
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
      this.assertRoutingHealthy()
      if (this.optInOnly && !isOptedIn(scope, this.policy())) {
        return { status: STATUS.noMatch, records: [], diagnostics: { backend: 'none', opted_in: false, read_only: this.readOnly } }
      }
      await this.scanner.policy(signal)
      const primaryStore = this.storeFor(scope)
      const legacySources = await this.legacySourcesForCheckoutRead(scope, primaryStore)
      const prepared = prepareQuery(query)
      const primarySrc = { store: primaryStore, project: scope.project, backend: primaryStore.kind, legacy: false }
      let ordered, stats, diagnostics
      const keyConflicts = []

      if (!legacySources.length) {
        if (prepared.empty) ({ docs: ordered, diagnostics } = await primaryStore.recent(scope.project, 30, { signal }))
        else {
          const found = await primaryStore.candidates(scope.project, prepared, { signal })
          ;({ stats, diagnostics } = found)
          ordered = rank(found.docs, prepared, stats).map(entry => entry.doc)
        }
      } else {
        const tombstone = await this.supersededLegacyKeys(scope.project, scope.checkoutDir)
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
            let merged = primary.docs.map(doc => ({ ...doc, _source: primarySrc }))
            let unstable = primary.diagnostics?.unstable ?? 0
            let invalid = primary.diagnostics?.invalid ?? 0
            let degraded = primary.diagnostics?.degraded ?? null
            let dbExists = primary.diagnostics?.database_exists
            const seenLegacyKeys = new Set()
            for (const legacySrc of legacySources) {
              const leg = await legacySrc.store.recent(legacySrc.project, 30, { signal })
              degraded ??= leg.diagnostics?.degraded ?? null
              dbExists ??= leg.diagnostics?.database_exists
              unstable += leg.diagnostics?.unstable ?? 0
              invalid += leg.diagnostics?.invalid ?? 0
              const visibleLegacy = leg.docs.filter(doc => !maskedKeys.has(doc.key) && !seenLegacyKeys.has(doc.key))
              for (const d of visibleLegacy) seenLegacyKeys.add(d.key)
              merged = mergeDocs(merged, primarySrc, visibleLegacy, legacySrc)
            }
            ordered = merged.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.key).localeCompare(String(b.key)))
            diagnostics = { degraded, database_exists: dbExists, unstable, invalid }
          } else {
            const primary = await primaryStore.candidates(scope.project, prepared, { signal })
            let merged = primary.docs.map(doc => ({ ...doc, _source: primarySrc }))
            let total = primary.stats?.total ?? 0
            const df = new Map(prepared.terms.map(term => [term, primary.stats?.df?.get(term) ?? 0]))
            let unstable = primary.diagnostics?.unstable ?? 0
            let invalid = primary.diagnostics?.invalid ?? 0
            let degraded = primary.diagnostics?.degraded ?? null
            let dbExists = primary.diagnostics?.database_exists
            let anyLegacy = false
            const seenLegacyKeys = new Set()
            for (const legacySrc of legacySources) {
              const leg = await legacySrc.store.candidates(legacySrc.project, prepared, { signal })
              degraded ??= leg.diagnostics?.degraded ?? null
              dbExists ??= leg.diagnostics?.database_exists
              unstable += leg.diagnostics?.unstable ?? 0
              invalid += leg.diagnostics?.invalid ?? 0
              const visibleLegacy = leg.docs.filter(doc => !maskedKeys.has(doc.key) && !seenLegacyKeys.has(doc.key))
              if (visibleLegacy.length) {
                anyLegacy = true
                for (const d of visibleLegacy) seenLegacyKeys.add(d.key)
                total += leg.stats?.total ?? 0
                for (const term of prepared.terms) df.set(term, (df.get(term) ?? 0) + (leg.stats?.df?.get(term) ?? 0))
                merged = mergeDocs(merged, primarySrc, visibleLegacy, legacySrc)
              }
            }
            stats = anyLegacy ? { total, df } : primary.stats
            ordered = rank(merged, prepared, stats).map(entry => entry.doc)
            diagnostics = { degraded, database_exists: dbExists, unstable, invalid }
          }
        }
      }

      const records = []
      let history = 0
      let legacyMatches = 0
      let lastLegacySrc = null
      for (const doc of ordered) {
        if (records.length >= limit) break
        signal?.throwIfAborted()
        const src = doc._source ?? primarySrc
        const loaded = await src.store.load(src.project, doc, { signal })
        if (!loaded) continue
        if (!prepared.empty && !assess(loaded.doc, prepared, stats).relevant) continue
        const stale = await staleness(loaded.record, scope.checkoutDir, { ttlDays: this.ttlDays })
        if (stale && !includeStale) continue
        if (loaded.record.status !== 'verified' && history++ >= maxTaskRecords) continue
        if (src.legacy) { legacyMatches++; lastLegacySrc = src }

        let creds = {}
        if (loaded.record.status === 'verified') {
          const contentDigest = loaded.meta?.contentDigest
            ?? digestHex(`${src.backend}:${src.project}:${loaded.record.key}:${loaded.record.revision}`)
          creds = this.buildRecordCredentials({
            canonicalProject: scope.project,
            key: loaded.record.key,
            backend: src.backend,
            slotProject: src.project,
            isLegacy: Boolean(src.legacy),
            revision: loaded.record.revision,
            contentDigest,
            includeWriteTokens,
          })
          // Check for exact cross-worktree/cross-backend conflicts on this key without leaking bodies.
          const probe = await this.probeKeyAcrossRepo(scope, loaded.record.key, { primaryStore, signal }).catch(() => null)
          if (probe && probe.unmaskedSources.length > 1) {
            keyConflicts.push({ key: loaded.record.key, code: 'KEY_CONFLICT', source_count: probe.unmaskedSources.length })
          }
        }
        records.push({ ...loaded.record, stale, ...creds })
      }
      const clean = records.length ? await this.scanner.sanitizeObject(records, signal) : []
      const degraded = diagnostics?.degraded ?? (keyConflicts.length ? 'key-conflict' : null)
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
          ...(keyConflicts.length ? { key_conflicts: keyConflicts } : {}),
          ...(legacyMatches && lastLegacySrc ? {
            legacy_worktree_records: legacyMatches,
            legacy_worktree_project: lastLegacySrc.project,
            legacy_worktree_backend: lastLegacySrc.store.kind,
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
    // Screen BEFORE opening or touching any store so scanner failures perform zero store access.
    const clean = await this.scanner.sanitizeObject({ title: input.title, summary: input.summary, evidence: input.evidence }, signal)
    const files = await Promise.all(input.files.map(file => fingerprint(scope.checkoutDir, file)))
    signal?.throwIfAborted()

    this.assertRoutingHealthy()
    const store = this.storeFor(scope)
    const probe = await this.probeKeyAcrossRepo(scope, input.key, { primaryStore: store, signal })

    if (probe.occupied.length > 0) {
      throw conflictError(`Key slot is occupied or unreadable (${probe.occupied[0].reason})`, 'SLOT_OCCUPIED')
    }

    if (input.expected === 0) {
      if (probe.unmaskedSources.length > 1) {
        throw conflictError('Key has conflicting copies across backends or worktrees; resolve conflict explicitly', 'KEY_CONFLICT')
      }
      if (probe.unmaskedSources.length === 1) {
        const existing = probe.unmaskedSources[0]
        if (existing.isLegacy || existing.backend !== store.kind) {
          throw conflictError('Key already exists in another worktree or backend; search and migrate with its current revision_token', 'REVISION_CONFLICT')
        }
        throw conflictError(`Memory revision changed; search it again before replacing it (current ${existing.revision})`, 'REVISION_CONFLICT')
      }
      const saved = await store.save(scope.project, { ...input, ...clean }, files, sourceSession, signal, { expectAbsent: true })
      const contentDigest = saved.content_digest ?? digestHex(`${store.kind}:${scope.project}:${input.key}:${saved.revision}`)
      const creds = this.buildRecordCredentials({
        canonicalProject: scope.project,
        key: input.key,
        backend: store.kind,
        slotProject: scope.project,
        isLegacy: false,
        revision: saved.revision,
        contentDigest,
        includeWriteTokens: true,
      })
      return { ...saved, ...creds, outcome: 'COMMITTED' }
    }

    // Update or migrate requires a valid opaque revision_token.
    const token = decodeRevisionToken(input.expectedToken)
    if (!token) {
      throw conflictError('Invalid or malformed expected_revision_token; search the key again')
    }
    if (token.projectDigest !== digestHex(scope.project) || token.key !== input.key || token.revision !== input.expected) {
      throw conflictError('Revision credential does not match this project, key or revision; search the key again')
    }
    if (probe.unmaskedSources.length === 0) {
      throw conflictError('Memory missing; positive expected_revision cannot create a new record')
    }
    if (probe.unmaskedSources.length > 1 && input.conflictResolution !== 'select_source') {
      throw conflictError('Key has conflicting copies across backends or worktrees; specify explicit source selection after inspection', 'KEY_CONFLICT')
    }
    const matched = probe.unmaskedSources.find(src =>
      src.backend === token.backend
      && digestHex(src.project) === token.slotDigest
      && Boolean(src.isLegacy) === token.legacy
      && src.revision === token.revision
      && src.contentDigest === token.contentDigest,
    )
    if (!matched) {
      throw conflictError('Memory source, generation or content changed; search the key again')
    }
    if (matched.isLegacy || matched.backend !== store.kind) {
      throw conflictError('Legacy or cross-backend migration requires the transactional operation ledger', 'LEGACY_LEDGER_REQUIRED')
    }
    const saved = await store.save(scope.project, { ...input, ...clean }, files, sourceSession, signal, {
      expectedContentDigest: matched.contentDigest,
    })
    const contentDigest = saved.content_digest ?? digestHex(`${store.kind}:${scope.project}:${input.key}:${saved.revision}`)
    const creds = this.buildRecordCredentials({
      canonicalProject: scope.project,
      key: input.key,
      backend: store.kind,
      slotProject: scope.project,
      isLegacy: false,
      revision: saved.revision,
      contentDigest,
      includeWriteTokens: true,
    })
    return { ...saved, ...creds, outcome: 'COMMITTED' }
  }

  async forget(scopeOrProject, keyOrArgs, revisionOrSignal, tokenOrOptions = null, maybeSignal = null, maybeActor = null) {
    const parsed = parseForgetInvocation(keyOrArgs, revisionOrSignal, tokenOrOptions, maybeSignal, maybeActor)
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor: parsed.actor, policy: this.policy(), kind: 'forget', configurationError: this.configurationError })
    const validated = validateForget(parsed.key, parsed.revision, parsed.options)
    // Fail closed BEFORE opening any store.
    await this.scanner.sanitize(validated.key, parsed.signal, false)
    this.assertRoutingHealthy()

    const store = this.storeFor(scope)
    const probe = await this.probeKeyAcrossRepo(scope, validated.key, { primaryStore: store, signal: parsed.signal })
    if (probe.occupied.length > 0) {
      throw conflictError(`Key slot is occupied or unreadable (${probe.occupied[0].reason})`, 'SLOT_OCCUPIED')
    }
    const token = decodeRevisionToken(validated.expectedToken)
    if (!token) {
      throw conflictError('Invalid or malformed expected_revision_token; search the key again')
    }
    if (token.projectDigest !== digestHex(scope.project) || token.key !== validated.key || token.revision !== validated.revision) {
      throw conflictError('Revision credential does not match this project, key or revision; search the key again')
    }
    if (probe.unmaskedSources.length === 0) {
      throw conflictError('Memory missing or revision changed; search it again')
    }
    if (probe.unmaskedSources.length > 1 && validated.conflictResolution !== 'select_source') {
      throw conflictError('Key has conflicting copies across backends or worktrees; specify explicit source selection after inspection', 'KEY_CONFLICT')
    }
    const matched = probe.unmaskedSources.find(src =>
      src.backend === token.backend
      && digestHex(src.project) === token.slotDigest
      && Boolean(src.isLegacy) === token.legacy
      && src.revision === token.revision
      && src.contentDigest === token.contentDigest,
    )
    if (!matched) {
      throw conflictError('Memory source, generation or content changed; search the key again')
    }
    if (matched.isLegacy || matched.backend !== store.kind) {
      throw conflictError('Legacy or cross-backend deletion requires the transactional operation ledger', 'LEGACY_LEDGER_REQUIRED')
    }
    const removed = await store.forget(scope.project, validated.key, validated.revision, parsed.signal, {
      expectedContentDigest: matched.contentDigest,
      expectedRowId: matched.rowId,
      onDeletePhase: this.onDeletePhase,
    })
    return { ...removed, outcome: 'COMMITTED' }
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
    this.assertRoutingHealthy()
    if (!this.usesMarkdown(scope)) return { created: false, skipped: true, reason: 'sqlite-no-journal' }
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
    const stores = Object.values(this.stores)
    this.stores = {}
    await Promise.allSettled(stores.map(store => store.close()))
  }
}

export const LocalEngine = MemoryService
