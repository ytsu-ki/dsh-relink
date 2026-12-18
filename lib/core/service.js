// Host-independent LocalEngine (MemoryService): routes each canonical repository to one
// writable backend, probes keys precisely across configured backends and Git-verified
// linked worktrees, enforces opaque revision credentials, and coordinates writes/deletes
// through a per-repository SQLite operation ledger with deterministic crash reconciliation.
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { SerialQueue } from './async.js'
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
import {
  canonicalLocation,
  inspectLedgerReadOnly,
  ledgerFilePath,
  readOperationReadOnly,
  withLedgerWriteTransaction,
} from './ledger.js'
import { verifyManagedStateReadOnly } from './state-verify.js'

export const STATUS = Object.freeze({ ok: 'ok', noMatch: 'no-match', degraded: 'degraded', withheld: 'withheld', unavailable: 'unavailable' })
const errorCode = error => /^[A-Z0-9_]+$/.test(String(error?.code ?? '')) ? error.code : error?.name === 'Error' ? 'UNEXPECTED' : String(error?.name ?? 'UNEXPECTED')

function conflictError(message, code = 'REVISION_CONFLICT', extra = {}) {
  return Object.assign(new Error(message), { code, outcome: 'NOT_APPLIED', ...extra })
}

function unknownOutcomeError(message, opId, code = 'OUTCOME_UNKNOWN', extra = {}) {
  return Object.assign(new Error(message), { code, outcome: 'OUTCOME_UNKNOWN', operation_id: opId, ...extra })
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

function safeParseJson(text) {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

function makeSaveRequestDigest({ opType, key, input, files, sourceTokenDigest, conflictResolution }) {
  return digestHex(JSON.stringify([
    opType,
    key,
    input.title,
    input.kind,
    input.summary,
    input.evidence,
    files,
    input.expected,
    sourceTokenDigest ?? null,
    conflictResolution ?? null,
  ]))
}

function makeDeleteRequestDigest({ key, revision, sourceTokenDigest, conflictResolution }) {
  return digestHex(JSON.stringify([
    'forget',
    key,
    revision,
    sourceTokenDigest,
    conflictResolution ?? null,
  ]))
}

export class MemoryService extends MemoryEngine {
  /**
   * sqlite / markdown: factories for the canonical stores, called on first use.
   * sqliteReadOnly: optional read-only SQLite factory used for zero-write probes.
   * stateDir: plugin state directory holding per-repo operation ledgers and v1 tombstones.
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
    lockTimeoutMs = 5000,
    onDeletePhase = null,
    onLedgerPhase = null,
    onPostCommitCleanup = null,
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
      lockTimeoutMs: Number.isInteger(lockTimeoutMs) && lockTimeoutMs >= 0 ? lockTimeoutMs : 5000,
      onDeletePhase: typeof onDeletePhase === 'function' ? onDeletePhase : null,
      onLedgerPhase: typeof onLedgerPhase === 'function' ? onLedgerPhase : null,
      onPostCommitCleanup: typeof onPostCommitCleanup === 'function' ? onPostCommitCleanup : null,
    })
    this.stores = {}
    this.ledgerQueue = new SerialQueue()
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

  effectiveStateDir() {
    return this.stateDir
      || this.stores.markdown?.stateDir
      || (this.stores.sqlite?.path ? resolve(dirname(this.stores.sqlite.path), '.dsh-relink-state') : '')
      || (this.stores.sqliteReadOnly?.path ? resolve(dirname(this.stores.sqliteReadOnly.path), '.dsh-relink-state') : '')
  }

  primaryStoreIdentity(primaryStore) {
    if (!primaryStore) return { primaryBackend: '', primaryStoreDigest: '', primaryStorePath: '' }
    const loc = primaryStore.kind === 'markdown'
      ? canonicalLocation(primaryStore.root)
      : canonicalLocation(primaryStore.path)
    return {
      primaryBackend: primaryStore.kind,
      primaryStoreDigest: loc ? digestHex(loc) : '',
      primaryStorePath: loc,
    }
  }

  ledgerPath(primaryProject) {
    return ledgerFilePath(this.effectiveStateDir(), primaryProject)
  }

  /**
   * Resolve the persistent Beta 1 v1 tombstone file path for `primaryProject`. Never creates dirs.
   */
  tombstonePath(primaryProject) {
    const root = this.effectiveStateDir()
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
   * Zero-write probe for records created in the other configured backend's canonical slot
   * (e.g., SQLite canonical records after switching to Markdown) or by 0.5.x/0.6.x under a
   * linked worktree's checkout path. Never reads other worktrees or swallows real store errors.
   */
  async legacySourcesForCheckoutRead(scope, primaryStore) {
    const found = []
    const otherBackend = primaryStore.kind === 'markdown' ? 'sqlite' : 'markdown'
    const otherStore = this.probeStoreForBackend(otherBackend, primaryStore)
    if (otherStore && typeof otherStore.hasProject === 'function') {
      let otherPresent = false
      try {
        otherPresent = await otherStore.hasProject(scope.project)
      } catch (error) {
        if (!(otherBackend === 'markdown' && primaryStore.kind === 'sqlite' && error?.code === 'VAULT_MISSING')) {
          throw error
        }
      }
      if (otherPresent) {
        found.push({ store: otherStore, project: scope.project, backend: otherBackend, legacy: false, crossBackend: true })
      }
    }
    if (!scope.checkoutDir || scope.checkoutDir === scope.project) return found
    const legacyProject = scope.checkoutDir
    const backends = primaryStore.kind === 'markdown' ? ['markdown', 'sqlite'] : ['sqlite', 'markdown']
    for (const kind of backends) {
      const store = this.probeStoreForBackend(kind, primaryStore)
      if (!store || typeof store.hasProject !== 'function') continue
      let present = false
      try {
        present = await store.hasProject(legacyProject)
      } catch (error) {
        if (kind === 'markdown' && primaryStore.kind === 'sqlite' && error?.code === 'VAULT_MISSING') continue
        throw error
      }
      if (present) found.push({ store, project: legacyProject, backend: kind, legacy: true, crossBackend: false })
    }
    return found
  }

  /** Discover all verified legacy worktree paths belonging to `scope.project`. */
  async discoverVerifiedWorktrees(scope) {
    const routing = this.assertRoutingHealthy()
    const worktreeInfo = await discoverGitWorktrees(scope.project, scope)
    if (worktreeInfo.status === 'failed') {
      throw new MemoryUnavailable(`Unable to verify linked worktrees (${worktreeInfo.reason})`, 'PROJECT_SCOPE_UNAVAILABLE')
    }
    const paths = new Set(worktreeInfo.worktrees)
    if (routing.legacyCheckout && routing.legacyCheckout !== scope.project && routing.canonical === scope.project) {
      paths.add(routing.legacyCheckout)
    }
    return [...paths].sort()
  }

  /**
   * Exact key probing across BOTH configured backends' canonical slots AND all Git-verified
   * linked worktree legacy slots belonging to `scope.project`. Never uses search Top-N and
   * never treats private/corrupt/unreadable/symlink slots as absent.
   */
  async probeKeyAcrossRepo(scope, key, { primaryStore = null, ledgerMasks = [], signal = null } = {}) {
    const primary = primaryStore ?? this.storeFor(scope)
    const primaryBackend = primary.kind
    const otherBackend = primaryBackend === 'markdown' ? 'sqlite' : 'markdown'
    const otherStore = this.probeStoreForBackend(otherBackend, primary)

    const tombstone = await this.readTombstoneState(scope.project)
    if (!tombstone.ok) {
      throw new MemoryUnavailable('Legacy worktree tombstone state is unreadable or corrupt', 'LEGACY_STATE_UNREADABLE')
    }

    const legacyPaths = await this.discoverVerifiedWorktrees(scope)

    const inspectSlot = async (store, backend, slotProject, isLegacy) => {
      if (!store) return null
      try {
        if (typeof store.inspectKey !== 'function') {
          const rev = typeof store.revisionOfKey === 'function' ? await store.revisionOfKey(slotProject, key) : 0
          if (!rev) return { state: 'absent', backend, project: slotProject, isLegacy }
          return { state: 'present', backend, project: slotProject, key, revision: rev, contentDigest: digestHex(`${backend}:${slotProject}:${key}:${rev}`), isLegacy }
        }
        const res = await store.inspectKey(slotProject, key, { signal })
        return { ...res, backend, project: slotProject, isLegacy }
      } catch (error) {
        if (backend === 'markdown' && primaryBackend === 'sqlite' && error?.code === 'VAULT_MISSING') {
          return { state: 'absent', backend, project: slotProject, isLegacy }
        }
        throw error
      }
    }

    const primarySlot = await inspectSlot(primary, primaryBackend, scope.project, false)
    const otherCanonicalSlot = otherStore ? await inspectSlot(otherStore, otherBackend, scope.project, false) : null

    const legacySlots = []
    for (const wtPath of legacyPaths) {
      const inPrimaryBk = await inspectSlot(primary, primaryBackend, wtPath, true)
      if (inPrimaryBk && inPrimaryBk.state !== 'absent') legacySlots.push(inPrimaryBk)
      if (otherStore) {
        const inOtherBk = await inspectSlot(otherStore, otherBackend, wtPath, true)
        if (inOtherBk && inOtherBk.state !== 'absent') legacySlots.push(inOtherBk)
      }
    }

    const findLedgerMask = (backend, slotProject, contentDigest) => {
      const slotDigest = digestHex(slotProject)
      return ledgerMasks.find(m =>
        m.key === key
        && m.source_backend === backend
        && m.source_slot_digest === slotDigest
        && (!m.source_content_digest || !contentDigest || m.source_content_digest === contentDigest),
      ) ?? null
    }

    const isMaskedByV1 = (slotProject) => {
      const star = tombstone.superseded['*']
      const exact = tombstone.superseded[slotProject]
      return (Array.isArray(star) && star.includes(key)) || (Array.isArray(exact) && exact.includes(key))
    }

    const occupied = []
    const unmaskedSources = []
    const maskedByLedger = []
    const maskedByV1Only = []
    let sameSlotConflict = false

    const pushSlot = (slot, isPrimaryCanonical) => {
      if (!slot || slot.state === 'absent') return
      if (slot.state === 'occupied') {
        if (isPrimaryCanonical || !slot.isLegacy) {
          occupied.push(slot)
        } else {
          const lMask = findLedgerMask(slot.backend, slot.project, null)
          if (!lMask && !isMaskedByV1(slot.project)) occupied.push(slot)
        }
        return
      }
      const items = slot.state === 'conflict' && Array.isArray(slot.candidates)
        ? slot.candidates.map(c => ({ ...c, backend: slot.backend, project: slot.project, isLegacy: slot.isLegacy }))
        : slot.state === 'present'
          ? [slot]
          : []
      if (slot.state === 'conflict' && items.length > 1) sameSlotConflict = true
      for (const item of items) {
        if (isPrimaryCanonical) {
          unmaskedSources.push(item)
          continue
        }
        const lMask = findLedgerMask(item.backend, item.project, item.contentDigest)
        if (lMask) {
          maskedByLedger.push({ slot: item, mask: lMask })
        } else if (item.isLegacy && isMaskedByV1(item.project)) {
          maskedByV1Only.push(item)
        } else {
          unmaskedSources.push(item)
        }
      }
    }

    pushSlot(primarySlot, true)
    pushSlot(otherCanonicalSlot, false)
    for (const slot of legacySlots) pushSlot(slot, false)

    return {
      primaryBackend,
      primarySlot,
      otherCanonicalSlot,
      legacySlots,
      occupied,
      unmaskedSources,
      maskedByLedger,
      maskedByV1Only,
      sameSlotConflict,
      tombstone,
    }
  }

  /** Build opaque revision_token and non-credential version_id for one loaded record. */
  buildRecordCredentials({
    storeEpoch = PRE_LEDGER_EPOCH,
    canonicalProject,
    key,
    backend,
    slotProject,
    relPath = '',
    relPathDigest = '',
    isLegacy,
    generation = null,
    revision,
    contentDigest,
    includeWriteTokens,
  }) {
    const projectDigest = digestHex(canonicalProject)
    const slotDigest = digestHex(slotProject)
    const resolvedRelPathDigest = backend === 'markdown'
      ? (relPathDigest || (relPath ? digestHex(relPath) : digestHex(`facts/${key}.md`)))
      : ''
    const resolvedRelPath = backend === 'markdown' ? (relPath || `facts/${key}.md`) : ''
    const resolvedGen = generation || (
      isLegacy
        ? legacyGenerationId(backend, slotProject, key, contentDigest, resolvedRelPath)
        : preLedgerGenerationId(backend, slotProject, key, contentDigest, resolvedRelPath)
    )
    const fields = {
      storeEpoch,
      projectDigest,
      key,
      backend,
      slotDigest,
      relPathDigest: resolvedRelPathDigest,
      legacy: isLegacy,
      generation: resolvedGen,
      revision,
      contentDigest,
    }
    return {
      version_id: makeVersionId(fields),
      ...(includeWriteTokens ? { revision_token: encodeRevisionToken(fields) } : {}),
    }
  }

  /** Validate token epoch + generation + source + physical path match against live ledger & physical slot. */
  validateTokenAgainstState({ token, canonicalProject, key, expectedRevision, meta, keyState, matchedSlot, sameSlotConflict = false }) {
    if (!token) throw conflictError('Invalid or malformed expected_revision_token; search the key again')
    if (token.projectDigest !== digestHex(canonicalProject) || token.key !== key || token.revision !== expectedRevision) {
      throw conflictError('Revision credential does not match this project, key or revision; search the key again')
    }
    if (!matchedSlot) {
      throw conflictError('Memory source, physical path, generation or content changed; search the key again')
    }
    if (matchedSlot.backend !== token.backend || digestHex(matchedSlot.project) !== token.slotDigest || Boolean(matchedSlot.isLegacy) !== token.legacy) {
      throw conflictError('Revision credential does not match the physical source slot; search the key again')
    }
    const slotRelPath = matchedSlot.backend === 'markdown' ? (matchedSlot.relPath || `facts/${key}.md`) : ''
    const slotRelPathDigest = matchedSlot.backend === 'markdown' ? (matchedSlot.relPathDigest || digestHex(slotRelPath)) : ''
    if (matchedSlot.backend === 'markdown' && token.relPathDigest && token.relPathDigest !== slotRelPathDigest) {
      throw conflictError('Memory physical file location changed; search the key again')
    }
    if (matchedSlot.backend === 'markdown' && !token.relPathDigest && slotRelPath !== `facts/${key}.md`) {
      throw conflictError('Memory physical file location changed; search the key again')
    }
    if (matchedSlot.revision !== token.revision || matchedSlot.contentDigest !== token.contentDigest) {
      throw conflictError('Memory content or revision changed; search the key again')
    }

    const isNonPrimary = Boolean(matchedSlot.isLegacy || (meta.primary_backend && matchedSlot.backend !== meta.primary_backend))

    // Epoch check:
    if (token.storeEpoch === PRE_LEDGER_EPOCH) {
      // Pre-ledger token is ONLY valid in epoch 1 for a key never yet written/deleted by 0.7
      // (or for a non-primary legacy / cross-backend slot whose generation is content-bound).
      if (meta.epoch_number !== 1) {
        throw conflictError('Store epoch has advanced; search the key again to obtain a current revision_token')
      }
      if (!isNonPrimary && keyState && !sameSlotConflict) {
        throw conflictError('Key has a newer managed generation; search the key again')
      }
      const expectedPreGen = matchedSlot.isLegacy
        ? legacyGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
        : preLedgerGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
      if (token.generation !== expectedPreGen) {
        throw conflictError('Revision generation mismatch; search the key again')
      }
      return
    }

    if (token.storeEpoch !== meta.store_epoch) {
      throw conflictError('Store epoch changed; search the key again to obtain a current revision_token')
    }

    if (isNonPrimary) {
      const expectedNonPrimaryGen = matchedSlot.isLegacy
        ? legacyGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
        : preLedgerGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
      if (token.generation !== expectedNonPrimaryGen) {
        throw conflictError('Source revision generation mismatch; search the key again')
      }
      return
    }

    // Same-slot Markdown duplicate disambiguation uses per-file path+content generation.
    if (sameSlotConflict) {
      const expectedCandGen = preLedgerGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
      if (token.generation !== expectedCandGen) {
        throw conflictError('Candidate revision generation mismatch; search the key again')
      }
      return
    }

    // Canonical primary slot with an active epoch token:
    if (keyState?.active_generation) {
      if (token.generation !== keyState.active_generation) {
        throw conflictError('Record generation changed; search the key again')
      }
    } else {
      const expectedPreGen = preLedgerGenerationId(matchedSlot.backend, matchedSlot.project, key, matchedSlot.contentDigest, slotRelPath)
      if (token.generation !== expectedPreGen) {
        throw conflictError('Record generation mismatch; search the key again')
      }
    }
  }

  /**
   * Reconcile one pending operation inside a ledger `BEGIN IMMEDIATE` transaction.
   * Distinguishes confirmed POST-STATE (finalize without rewriting), confirmed PRE-STATE
   * (caller decides revoke vs advance), and UNVERIFIABLE/EXTERNAL EDIT (isolate & stop).
   */
  async reconcileOpInTx(tx, op, scope, primaryStore, signal) {
    const meta = tx.getMeta()
    const masksToApply = safeParseJson(op.mask_targets_json) ?? []

    if (op.op_type === 'create' || op.op_type === 'update' || op.op_type === 'migrate') {
      // Never guess on legacy/incomplete intents that lack expected post-state digests.
      if (!op.target_content_digest || (primaryStore.kind === 'sqlite' && !op.target_fts_digest)) {
        tx.markKeyIsolated(op.key, primaryStore.kind, op.target_slot_digest || '', op.op_id, 'MISSING_EXPECTED_DIGEST')
        tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'MISSING_EXPECTED_DIGEST' })
        return { resolution: 'OUTCOME_UNKNOWN', op }
      }
      if (primaryStore.kind === 'sqlite') {
        const inspected = await primaryStore.inspectKey(scope.project, op.key)
        const postMatches = inspected.state === 'present'
          && inspected.contentDigest === op.target_content_digest
          && inspected.ftsDigest === op.target_fts_digest
          && inspected.revision === op.target_revision
        if (postMatches) {
          tx.setKeyState({
            key: op.key,
            activeGeneration: op.target_generation,
            status: 'active',
            backend: 'sqlite',
            slotDigest: op.target_slot_digest,
            revision: op.target_revision,
            contentDigest: op.target_content_digest,
            lastOpId: op.op_id,
          })
          for (const m of masksToApply) {
            tx.upsertMask({ ...m, opId: op.op_id, targetGeneration: op.target_generation })
          }
          const creds = this.buildRecordCredentials({
            storeEpoch: meta.store_epoch,
            canonicalProject: scope.project,
            key: op.key,
            backend: 'sqlite',
            slotProject: scope.project,
            isLegacy: false,
            generation: op.target_generation,
            revision: op.target_revision,
            contentDigest: op.target_content_digest,
            includeWriteTokens: true,
          })
          const safeReceipt = {
            operation_id: op.op_id,
            outcome: 'COMMITTED',
            key: op.key,
            revision: op.target_revision,
            generation: op.target_generation,
            updated_at: inspected.updatedAt,
          }
          tx.updateOpStatus(op.op_id, 'COMMITTED', { resultCode: 'COMMITTED', resultObj: safeReceipt })
          return {
            resolution: 'COMMITTED',
            receipt: {
              ...safeReceipt,
              ...creds,
              files: inspected.record?.files ?? [],
              reconciled: true,
            },
          }
        }
        const expectedPreRev = Number.isSafeInteger(op.target_pre_revision) ? op.target_pre_revision : op.source_revision
        const expectedPreDigest = op.target_pre_content_digest ?? op.source_content_digest
        const preMatches = (op.op_type === 'create' || op.op_type === 'migrate')
          ? inspected.state === 'absent'
          : (inspected.state === 'present' && inspected.contentDigest === expectedPreDigest && inspected.revision === expectedPreRev)
        if (preMatches) {
          return { resolution: 'PRE_STATE', op }
        }
        tx.markKeyIsolated(op.key, 'sqlite', op.target_slot_digest, op.op_id, 'RECONCILE_UNVERIFIABLE')
        tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'RECONCILE_UNVERIFIABLE' })
        return { resolution: 'OUTCOME_UNKNOWN', op }
      }

      // Markdown store reconciliation:
      const targetRelPath = op.target_rel_path || null
      const ledgerMasksToApply = masksToApply.filter(m => m.kind !== 'disambiguate_md')
      const disambiguateMdTargets = masksToApply.filter(m => m.kind === 'disambiguate_md')
      const rawSlot = await primaryStore.inspectRawSlot(scope.project, op.key, targetRelPath)
      if (rawSlot.state === 'present' && rawSlot.contentDigest === op.target_content_digest) {
        // Verify all disambiguated duplicate files were archived to trash before finalizing COMMITTED.
        let disambiguateOk = true
        for (const dup of disambiguateMdTargets) {
          const dupSrc = await primaryStore.inspectRawSlot(scope.project, op.key, dup.relPath)
          const dupTrash = await primaryStore.inspectTrashSlot(dup.trashSlot)
          if (dupSrc.state === 'present' && dupSrc.contentDigest === dup.contentDigest && dupTrash.state === 'present' && dupTrash.contentDigest === dup.contentDigest) {
            await primaryStore.removeVerifiedSource(scope.project, op.key, dup.contentDigest, dup.relPath)
            await primaryStore.cleanupTrashTemp(dup.trashSlot)
          } else if (dupSrc.state === 'present' && dupSrc.contentDigest === dup.contentDigest && dupTrash.state === 'absent') {
            await primaryStore.archiveDuplicateToTrash(scope.project, op.key, dup.relPath, dup.contentDigest, dup.trashSlot)
          } else if (!(dupSrc.state === 'absent' && dupTrash.state === 'present' && dupTrash.contentDigest === dup.contentDigest)) {
            disambiguateOk = false
            break
          }
        }
        if (!disambiguateOk) {
          tx.markKeyIsolated(op.key, 'markdown', op.target_slot_digest, op.op_id, 'DISAMBIGUATE_EVIDENCE_MISMATCH')
          tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'DISAMBIGUATE_EVIDENCE_MISMATCH' })
          return { resolution: 'OUTCOME_UNKNOWN', op }
        }
        const cleanup = await primaryStore.cleanupTempFile(scope.project, op.temp_slot, targetRelPath)
        await primaryStore.remember(rawSlot.path).catch(() => {})
        tx.setKeyState({
          key: op.key,
          activeGeneration: op.target_generation,
          status: 'active',
          backend: 'markdown',
          slotDigest: op.target_slot_digest,
          revision: op.target_revision,
          contentDigest: op.target_content_digest,
          lastOpId: op.op_id,
        })
        for (const m of ledgerMasksToApply) {
          tx.upsertMask({ ...m, opId: op.op_id, targetGeneration: op.target_generation })
        }
        const creds = this.buildRecordCredentials({
          storeEpoch: meta.store_epoch,
          canonicalProject: scope.project,
          key: op.key,
          backend: 'markdown',
          slotProject: scope.project,
          relPath: rawSlot.relPath,
          relPathDigest: rawSlot.relPathDigest,
          isLegacy: false,
          generation: op.target_generation,
          revision: op.target_revision,
          contentDigest: op.target_content_digest,
          includeWriteTokens: true,
        })
        const finalOutcome = cleanup.warning ? 'COMMITTED_PENDING' : 'COMMITTED'
        const safeReceipt = {
          operation_id: op.op_id,
          outcome: finalOutcome,
          key: op.key,
          revision: op.target_revision,
          generation: op.target_generation,
          rel_path: rawSlot.relPath,
          ...(cleanup.warning ? { warning: cleanup.warning } : {}),
        }
        tx.updateOpStatus(op.op_id, finalOutcome, { resultCode: finalOutcome, resultObj: safeReceipt })
        return {
          resolution: finalOutcome,
          receipt: {
            ...safeReceipt,
            ...creds,
            path: rawSlot.path,
            written: true,
            reconciled: true,
          },
        }
      }
      const expectedPreDigest = op.target_pre_content_digest ?? op.source_content_digest
      const preMatches = (op.op_type === 'create' || op.op_type === 'migrate')
        ? rawSlot.state === 'absent'
        : (rawSlot.state === 'present' && rawSlot.contentDigest === expectedPreDigest)
      if (preMatches) {
        await primaryStore.cleanupTempFile(scope.project, op.temp_slot, targetRelPath)
        return { resolution: 'PRE_STATE', op }
      }
      // If an update target disappeared from targetRelPath before publish, check whether the exact
      // unmodified pre-state bytes were externally renamed to another path in facts/ -- if so, this
      // write provably never published (`NOT_APPLIED`) and must reject with REVISION_CONFLICT
      // without isolating the key or mutating the renamed file!
      if (op.op_type === 'update' && rawSlot.state === 'absent' && expectedPreDigest) {
        const liveCheck = await primaryStore.inspectKey(scope.project, op.key, { signal }).catch(() => null)
        if (liveCheck?.state === 'present' && liveCheck.contentDigest === expectedPreDigest && liveCheck.relPath !== rawSlot.relPath) {
          await primaryStore.cleanupTempFile(scope.project, op.temp_slot, targetRelPath)
          return { resolution: 'MOVED_PRE_STATE', op }
        }
      }
      // Target was externally edited or is unreadable/unknown: preserve evidence, never restore history over it.
      tx.markKeyIsolated(op.key, 'markdown', op.target_slot_digest, op.op_id, 'TARGET_EXTERNALLY_MODIFIED')
      tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'TARGET_EXTERNALLY_MODIFIED' })
      return { resolution: 'OUTCOME_UNKNOWN', op }
    }

    // Delete operation reconciliation (`delete_primary` or `delete_legacy`):
    if (!op.source_content_digest) {
      tx.markKeyIsolated(op.key, op.source_backend || primaryStore.kind, op.source_slot_digest || '', op.op_id, 'MISSING_EXPECTED_DIGEST')
      tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'MISSING_EXPECTED_DIGEST' })
      return { resolution: 'OUTCOME_UNKNOWN', op }
    }
    let sourceProjectPath = null
    if (op.op_type === 'delete_primary') {
      if (digestHex(scope.project) === op.source_slot_digest) sourceProjectPath = scope.project
    } else {
      const candidates = await this.discoverVerifiedWorktrees(scope)
      if (scope.checkoutDir && scope.checkoutDir !== scope.project && !candidates.includes(scope.checkoutDir)) {
        candidates.push(scope.checkoutDir)
      }
      // Also allow canonical project if cross-backend canonical copy was being deleted.
      if (digestHex(scope.project) === op.source_slot_digest) sourceProjectPath = scope.project
      else sourceProjectPath = candidates.find(p => digestHex(p) === op.source_slot_digest) ?? null
    }
    if (!sourceProjectPath) {
      tx.markKeyIsolated(op.key, op.source_backend || primaryStore.kind, op.source_slot_digest || '', op.op_id, 'SOURCE_SLOT_UNRESOLVABLE')
      tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'SOURCE_SLOT_UNRESOLVABLE' })
      return { resolution: 'OUTCOME_UNKNOWN', op }
    }

    const sourceStore = this.storeByKind(op.source_backend)
    if (op.source_backend === 'sqlite') {
      const inspected = await sourceStore.inspectKey(sourceProjectPath, op.key)
      const intact = inspected.state === 'present'
        && inspected.contentDigest === op.source_content_digest
        && inspected.revision === op.source_revision
        && (!Number.isSafeInteger(op.source_rowid) || inspected.rowId === op.source_rowid)
      if (intact) {
        return { resolution: 'SOURCE_INTACT', op, sourceStore, sourceProjectPath, inspected }
      }
      if (inspected.state === 'absent') {
        let canFinalizeDeleted = false
        if (!Number.isSafeInteger(op.source_rowid)) {
          // Without recorded source_rowid we cannot verify FTS cleanup; fail closed.
          canFinalizeDeleted = false
        } else if (typeof sourceStore.inspectRowIdOwner === 'function') {
          const rowOwner = await sourceStore.inspectRowIdOwner(op.source_rowid)
          if (!rowOwner.hasRow && !rowOwner.hasFts) {
            // Both memories row and FTS row are completely removed.
            canFinalizeDeleted = true
          } else if (
            rowOwner.hasRow
            && rowOwner.hasFts
            && rowOwner.ftsConsistent
            && (rowOwner.owner.project !== sourceProjectPath || rowOwner.owner.key !== op.key)
            && rowOwner.owner.contentDigest !== op.source_content_digest
          ) {
            // Legitimate SQLite rowid reuse: the freed rowid and its FTS entry now provably
            // belong to a different valid record; finalize our completed deletion without touching it.
            canFinalizeDeleted = true
          } else {
            // True orphan FTS row (no owning memories row) or inconsistent FTS: stop safely!
            canFinalizeDeleted = false
          }
        } else {
          const orphanFts = await sourceStore.hasFtsRow(op.source_rowid)
          canFinalizeDeleted = !orphanFts
        }
        if (canFinalizeDeleted) {
          if (op.op_type === 'delete_primary') {
            tx.setKeyState({
              key: op.key,
              activeGeneration: null,
              status: 'deleted',
              backend: 'sqlite',
              slotDigest: op.source_slot_digest,
              revision: null,
              contentDigest: null,
              lastOpId: op.op_id,
            })
          } else {
            tx.upsertMask({
              key: op.key,
              sourceBackend: 'sqlite',
              sourceSlotDigest: op.source_slot_digest,
              sourceContentDigest: op.source_content_digest,
              reason: 'deleted',
              opId: op.op_id,
            })
          }
          const safeReceipt = { forgotten: op.key, operation_id: op.op_id, outcome: 'COMMITTED' }
          tx.updateOpStatus(op.op_id, 'COMMITTED', { resultCode: 'COMMITTED', resultObj: safeReceipt })
          return { resolution: 'COMMITTED', receipt: { ...safeReceipt, reconciled: true } }
        }
      }
      tx.markKeyIsolated(op.key, 'sqlite', op.source_slot_digest, op.op_id, 'SOURCE_MODIFIED')
      tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'SOURCE_MODIFIED' })
      return { resolution: 'OUTCOME_UNKNOWN', op }
    }

    // Markdown delete reconciliation (checks BOTH source physical path and deterministic trash slot):
    const sourceRelPath = op.source_rel_path || null
    const src = await sourceStore.inspectRawSlot(sourceProjectPath, op.key, sourceRelPath)
    const trash = await sourceStore.inspectTrashSlot(op.trash_slot)
    const srcIntact = src.state === 'present' && src.contentDigest === op.source_content_digest
    const trashIntact = trash.state === 'present' && trash.contentDigest === op.source_content_digest

    if (srcIntact && trash.state === 'absent') {
      return { resolution: 'SOURCE_INTACT', op, sourceStore, sourceProjectPath, src }
    }
    if (srcIntact && trashIntact) {
      return { resolution: 'BOTH_PRESENT_VERIFIED', op, sourceStore, sourceProjectPath, src, trash }
    }
    if (src.state === 'absent' && trashIntact) {
      await sourceStore.cleanupTrashTemp(op.trash_slot)
      const afterProbe = await this.probeKeyAcrossRepo(scope, op.key, { primaryStore, ledgerMasks: tx.getMasksForKey(op.key), signal }).catch(() => null)
      const remainingCopies = afterProbe ? afterProbe.unmaskedSources.length : 0
      if (op.op_type === 'delete_primary') {
        if (remainingCopies === 0) {
          tx.setKeyState({
            key: op.key,
            activeGeneration: null,
            status: 'deleted',
            backend: 'markdown',
            slotDigest: op.source_slot_digest,
            revision: null,
            contentDigest: null,
            lastOpId: op.op_id,
          })
        }
      } else if (remainingCopies === 0 || !afterProbe?.unmaskedSources.some(s => s.backend === 'markdown' && digestHex(s.project) === op.source_slot_digest)) {
        tx.upsertMask({
          key: op.key,
          sourceBackend: 'markdown',
          sourceSlotDigest: op.source_slot_digest,
          sourceContentDigest: op.source_content_digest,
          reason: 'deleted',
          opId: op.op_id,
        })
      }
      const safeReceipt = {
        forgotten: op.key,
        operation_id: op.op_id,
        outcome: 'COMMITTED',
        recoverable_slot: op.trash_slot,
        ...(remainingCopies > 0 ? { partial_removal: true, key_still_present: true, remaining_copies: remainingCopies } : {}),
      }
      tx.updateOpStatus(op.op_id, 'COMMITTED', { resultCode: 'COMMITTED', resultObj: safeReceipt })
      return { resolution: 'COMMITTED', receipt: { ...safeReceipt, recoverable_at: trash.path, reconciled: true } }
    }
    // Source changed, trash incomplete/corrupt, or evidence missing: stop and protect files.
    tx.markKeyIsolated(op.key, 'markdown', op.source_slot_digest, op.op_id, 'DELETE_EVIDENCE_MISMATCH')
    tx.updateOpStatus(op.op_id, 'OUTCOME_UNKNOWN', { resultCode: 'OUTCOME_UNKNOWN', errorCode: 'DELETE_EVIDENCE_MISMATCH' })
    return { resolution: 'OUTCOME_UNKNOWN', op }
  }

  /** Reconstruct a safe receipt for an already-COMMITTED operation without mutating anything. */
  receiptForCommittedOp(op, meta, scope, primaryStore) {
    const stored = safeParseJson(op.result_json) ?? {}
    if (op.op_type === 'delete_primary' || op.op_type === 'delete_legacy') {
      const trashPath = op.trash_slot && op.source_backend === 'markdown'
        ? this.stores.markdown?.trashPath?.(op.trash_slot) ?? resolve(this.effectiveStateDir(), 'trash', op.trash_slot)
        : undefined
      return {
        forgotten: op.key,
        operation_id: op.op_id,
        outcome: op.status,
        ...(stored.partial_removal ? { partial_removal: true, key_still_present: true, remaining_copies: stored.remaining_copies } : {}),
        ...(trashPath ? { recoverable_at: trashPath } : {}),
        idempotent_replay: true,
      }
    }
    const targetRelPath = op.target_rel_path || stored.rel_path || ''
    const creds = this.buildRecordCredentials({
      storeEpoch: meta.store_epoch,
      canonicalProject: scope.project,
      key: op.key,
      backend: op.target_backend,
      slotProject: scope.project,
      relPath: targetRelPath,
      isLegacy: false,
      generation: op.target_generation,
      revision: op.target_revision,
      contentDigest: op.target_content_digest,
      includeWriteTokens: true,
    })
    return {
      key: op.key,
      revision: op.target_revision,
      generation: op.target_generation,
      operation_id: op.op_id,
      outcome: op.status,
      ...(stored.updated_at !== undefined ? { updated_at: stored.updated_at } : {}),
      ...(stored.warning ? { warning: stored.warning } : {}),
      ...(primaryStore?.kind === 'markdown' ? { path: primaryStore.notePath(scope.project, op.key, targetRelPath || null) } : {}),
      ...creds,
      idempotent_replay: true,
    }
  }

  /** Read-only status summary of the per-repo ledger (zero dirs, files, locks or repairs). */
  async ledgerStatus(scopeOrProject) {
    try {
      const scope = normalizeScope(scopeOrProject)
      if (scope.remote || !scope.project) return { status: 'unavailable' }
      this.assertRoutingHealthy()
      const primaryStore = this.storeFor(scope)
      const { primaryBackend, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
      const verified = verifyManagedStateReadOnly({
        canonicalProject: scope.project,
        primaryBackend,
        primaryStorePath,
        stateDir: this.effectiveStateDir(),
        strictEra: false,
        requireManaged: false,
      })
      if (!verified.ok) {
        return { status: 'error', code: verified.code }
      }
      const state = verified.ledger
      if (state.missing) {
        return {
          status: state.degraded ? 'degraded' : 'uninitialized',
          ...(state.degraded ? { degraded: state.degraded } : {}),
          store_epoch: PRE_LEDGER_EPOCH,
          epoch_number: 0,
          pending_operations: [],
          isolated_keys: [],
        }
      }
      return {
        status: state.pendingOps.length || state.isolatedKeys.size ? 'degraded' : 'ok',
        store_group_id: state.meta.store_group_id ?? null,
        ledger_id: state.meta.ledger_id ?? null,
        ledger_seq: Number.isSafeInteger(state.meta.ledger_seq) ? state.meta.ledger_seq : 1,
        store_epoch: state.meta.store_epoch,
        epoch_number: state.meta.epoch_number,
        tracked_keys: state.generations.size,
        legacy_masks: state.masks.length,
        pending_operations: state.pendingOps.map(op => ({
          op_id: op.op_id,
          key: op.key,
          op_type: op.op_type,
          status: op.status,
        })),
        isolated_keys: [...state.isolatedKeys].sort(),
      }
    } catch (error) {
      return { status: 'error', code: errorCode(error) }
    }
  }

  /** Read-only lookup of one operation by `operation_id` (zero writes). */
  async operationStatus(scopeOrProject, opId) {
    const scope = normalizeScope(scopeOrProject)
    if (scope.remote) throw new MemoryUnavailable('Remote host is unsupported', 'REMOTE_HOST_UNSUPPORTED')
    this.assertRoutingHealthy()
    const primaryStore = this.storeFor(scope)
    const { primaryBackend, primaryStoreDigest, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
    const verified = verifyManagedStateReadOnly({
      canonicalProject: scope.project,
      primaryBackend,
      primaryStorePath,
      stateDir: this.effectiveStateDir(),
      strictEra: false,
      requireManaged: false,
    })
    if (!verified.ok) throw new MemoryUnavailable(verified.reason, verified.code)
    const res = readOperationReadOnly({
      ledgerPath: this.ledgerPath(scope.project),
      opId,
      projectDigest: digestHex(scope.project),
      primaryBackend,
      primaryStoreDigest,
    })
    if (!res.ok) throw new MemoryUnavailable(res.reason, res.code)
    if (!res.operation) return { found: false, operation_id: opId }
    const op = res.operation
    return {
      found: true,
      operation_id: op.op_id,
      key: op.key,
      op_type: op.op_type,
      status: op.status,
      outcome: op.result_code ?? op.status,
      error_code: op.error_code ?? null,
      result: safeParseJson(op.result_json),
    }
  }

  /**
   * Explicitly reconcile one pending operation (`PREPARED` / `COMMITTED_PENDING`).
   * For writes: finalizes if post-state is complete, revokes to `NOT_APPLIED` if pre-state is
   * intact, or marks `OUTCOME_UNKNOWN` if unverifiable.
   * For deletes: resumes removal if source is intact, finalizes if removed & proven, or stops
   * with `OUTCOME_UNKNOWN` if source changed or evidence is insufficient.
   */
  async reconcileOperation(scopeOrProject, opId, { signal = null, actor = null } = {}) {
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor, policy: this.policy(), kind: 'reconcile', configurationError: this.configurationError })
    this.assertRoutingHealthy()
    const primaryStore = this.storeFor(scope)
    const { primaryBackend, primaryStoreDigest, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
    const lp = this.ledgerPath(scope.project)
    return withLedgerWriteTransaction({
      ledgerPath: lp,
      projectDigest: digestHex(scope.project),
      primaryBackend,
      primaryStoreDigest,
      storePath: primaryStorePath,
      canonicalProject: scope.project,
      stateDir: this.effectiveStateDir(),
      busyTimeoutMs: this.lockTimeoutMs,
      requireExisting: true,
      signal,
      queue: this.ledgerQueue,
    }, async tx => {
      const op = tx.getOperation(opId)
      if (!op) throw conflictError('Operation not found in ledger', 'OPERATION_NOT_FOUND')
      if (op.status === 'COMMITTED') {
        return this.receiptForCommittedOp(op, tx.getMeta(), scope, primaryStore)
      }
      if (op.status === 'NOT_APPLIED') {
        return { operation_id: op.op_id, key: op.key, outcome: 'NOT_APPLIED', reconciled: true }
      }
      if (op.status === 'OUTCOME_UNKNOWN') {
        throw unknownOutcomeError('Operation outcome is unknown and requires manual inspection', op.op_id)
      }
      const res = await this.reconcileOpInTx(tx, op, scope, primaryStore, signal)
      if (res.resolution === 'COMMITTED' || res.resolution === 'COMMITTED_PENDING') {
        return res.receipt
      }
      if (res.resolution === 'PRE_STATE' || res.resolution === 'MOVED_PRE_STATE') {
        tx.updateOpStatus(op.op_id, 'NOT_APPLIED', { resultCode: 'NOT_APPLIED', resultObj: { operation_id: op.op_id, key: op.key, outcome: 'NOT_APPLIED' } })
        return { operation_id: op.op_id, key: op.key, outcome: 'NOT_APPLIED', reconciled: true }
      }
      if (res.resolution === 'SOURCE_INTACT' || res.resolution === 'BOTH_PRESENT_VERIFIED') {
        return this.#executeDeleteBodyInTx(tx, op, res, scope, signal)
      }
      return { _commitAndThrow: unknownOutcomeError('Operation outcome could not be verified; key isolated for manual check', op.op_id) }
    })
  }

  /**
   * Controlled store-group epoch refresh (e.g. after stopping 0.6 processes and returning to 0.7).
   * Bumps store_epoch so every pre-refresh client token expires immediately.
   */
  async refreshStoreEpoch(scopeOrProject, { signal = null, actor = null } = {}) {
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor, policy: this.policy(), kind: 'refresh-epoch', configurationError: this.configurationError })
    this.assertRoutingHealthy()
    const primaryStore = this.storeFor(scope)
    const { primaryBackend, primaryStoreDigest, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
    const lp = this.ledgerPath(scope.project)
    return withLedgerWriteTransaction({
      ledgerPath: lp,
      projectDigest: digestHex(scope.project),
      primaryBackend,
      primaryStoreDigest,
      storePath: primaryStorePath,
      canonicalProject: scope.project,
      stateDir: this.effectiveStateDir(),
      busyTimeoutMs: this.lockTimeoutMs,
      signal,
      queue: this.ledgerQueue,
    }, async tx => {
      const pending = tx.getPendingOps()
      if (pending.length > 0) {
        throw conflictError('Cannot refresh store epoch while pending operations exist; reconcile them first', 'OPERATION_PENDING')
      }
      // Unconditionally bump epoch so every invocation mints a brand-new store_epoch and
      // invalidates all prior client tokens (including repeated refreshes with no intervening writes).
      const next = tx.bumpEpoch()
      return {
        store_epoch: next.store_epoch,
        epoch_number: next.epoch_number,
        primary_backend: next.primary_backend,
      }
    })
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
      const { primaryBackend, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
      const verifiedState = verifyManagedStateReadOnly({
        canonicalProject: scope.project,
        primaryBackend,
        primaryStorePath,
        stateDir: this.effectiveStateDir(),
        strictEra: false,
        requireManaged: false,
      })
      if (!verifiedState.ok) {
        return {
          status: STATUS.unavailable,
          records: [],
          diagnostics: { backend: primaryStore.kind, code: verifiedState.code, reason: verifiedState.reason },
        }
      }
      const ledgerState = verifiedState.ledger

      const pendingOps = ledgerState.pendingOps
      const blockedKeys = new Set(ledgerState.isolatedKeys)
      const pendingSummary = pendingOps.map(op => ({
        op_id: op.op_id,
        key: op.key,
        op_type: op.op_type,
        status: op.status,
      }))
      const storeEpoch = ledgerState.meta?.store_epoch ?? PRE_LEDGER_EPOCH

      const legacySources = ledgerState.degraded ? [] : await this.legacySourcesForCheckoutRead(scope, primaryStore)
      const prepared = prepareQuery(query)
      const primarySrc = { store: primaryStore, project: scope.project, backend: primaryStore.kind, legacy: false }
      let ordered, stats, diagnostics
      const keyConflicts = []

      const findLedgerMask = (backend, slotProject, key) => {
        const slotDigest = digestHex(slotProject)
        return ledgerState.masks.find(m => m.key === key && m.source_backend === backend && m.source_slot_digest === slotDigest) ?? null
      }
      const isLegacyDocMaskedInLedger = async (legacySrc, key) => {
        const mask = findLedgerMask(legacySrc.backend, legacySrc.project, key)
        if (!mask) return false
        if (!mask.source_content_digest) return true
        if (typeof legacySrc.store.inspectKey !== 'function') return true
        const inspected = await legacySrc.store.inspectKey(legacySrc.project, key, { signal }).catch(() => null)
        if (!inspected) return true
        return inspected.state === 'present' && inspected.contentDigest === mask.source_content_digest
      }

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
          const baseMasked = new Set([...tombstone.keys, ...primaryKeys])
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
              const visibleLegacy = []
              for (const doc of leg.docs) {
                if (legacySrc.legacy ? baseMasked.has(doc.key) : primaryKeys.has(doc.key)) continue
                if (seenLegacyKeys.has(doc.key)) continue
                if (await isLegacyDocMaskedInLedger(legacySrc, doc.key)) continue
                visibleLegacy.push(doc)
              }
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
              const visibleLegacy = []
              for (const doc of leg.docs) {
                if (legacySrc.legacy ? baseMasked.has(doc.key) : primaryKeys.has(doc.key)) continue
                if (seenLegacyKeys.has(doc.key)) continue
                if (await isLegacyDocMaskedInLedger(legacySrc, doc.key)) continue
                visibleLegacy.push(doc)
              }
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
      const emittedVerifiedKeys = new Set()
      const reportedConflictKeys = new Set()
      const occupiedKeys = []
      const reportedOccupiedKeys = new Set()
      const probeCache = new Map()
      const getProbe = async key => {
        if (ledgerState.degraded) return null
        if (!probeCache.has(key)) {
          probeCache.set(key, await this.probeKeyAcrossRepo(scope, key, {
            primaryStore,
            ledgerMasks: ledgerState.masks,
            signal,
          }).catch(() => null))
        }
        return probeCache.get(key)
      }
      const recordConflictDiagnostic = (key, probe) => {
        if (reportedConflictKeys.has(key)) return
        reportedConflictKeys.add(key)
        const candidates = probe.unmaskedSources.map(src => {
          const isPrimaryUnique = !src.isLegacy && src.backend === primaryStore.kind && !probe.sameSlotConflict
          const keyRow = isPrimaryUnique ? ledgerState.generations.get(key) : null
          const generation = isPrimaryUnique && keyRow?.active_generation ? keyRow.active_generation : null
          const cCreds = this.buildRecordCredentials({
            storeEpoch,
            canonicalProject: scope.project,
            key,
            backend: src.backend,
            slotProject: src.project,
            relPath: src.relPath ?? '',
            relPathDigest: src.relPathDigest ?? '',
            isLegacy: Boolean(src.isLegacy),
            generation,
            revision: src.revision,
            contentDigest: src.contentDigest,
            includeWriteTokens,
          })
          return {
            candidate_id: src.candidateId || `cand_${digestHex(`${src.backend}:${src.project}:${src.relPath || ''}`).slice(0, 12)}`,
            backend: src.backend,
            slot_digest: digestHex(src.project).slice(0, 16),
            ...(src.relPathDigest ? { rel_path_digest: src.relPathDigest.slice(0, 16) } : {}),
            legacy: Boolean(src.isLegacy),
            revision: src.revision,
            content_digest: src.contentDigest,
            ...(src.updatedAt !== undefined ? { updated_at: src.updatedAt } : {}),
            ...cCreds,
          }
        })
        keyConflicts.push({
          key,
          code: 'KEY_CONFLICT',
          source_count: probe.unmaskedSources.length,
          ...(probe.sameSlotConflict ? { same_slot_duplicate: true } : {}),
          candidates,
        })
      }
      const recordOccupiedDiagnostic = (key, probe) => {
        if (reportedOccupiedKeys.has(key)) return
        reportedOccupiedKeys.add(key)
        occupiedKeys.push({
          key,
          code: 'SLOT_OCCUPIED',
          reason: probe.occupied[0]?.reason || 'OCCUPIED',
        })
      }

      let history = 0
      let legacyMatches = 0
      let lastLegacySrc = null
      let excludedPendingOrIsolated = false

      for (const doc of ordered) {
        if (blockedKeys.has(doc.key)) {
          excludedPendingOrIsolated = true
          continue
        }
        if (records.length >= limit) break
        signal?.throwIfAborted()
        const src = doc._source ?? primarySrc
        const loaded = await src.store.load(src.project, doc, { signal })
        if (!loaded) continue
        if (blockedKeys.has(loaded.record.key)) {
          excludedPendingOrIsolated = true
          continue
        }
        if (src.legacy || src.crossBackend) {
          const postMask = findLedgerMask(src.backend, src.project, loaded.record.key)
          if (postMask && (!postMask.source_content_digest || postMask.source_content_digest === loaded.meta?.contentDigest)) {
            continue
          }
        }
        if (!prepared.empty && !assess(loaded.doc, prepared, stats).relevant) continue
        const stale = await staleness(loaded.record, scope.checkoutDir, { ttlDays: this.ttlDays })
        if (stale && !includeStale) continue
        if (loaded.record.status !== 'verified' && history++ >= maxTaskRecords) continue

        let creds = {}
        if (loaded.record.status === 'verified') {
          const probe = await getProbe(loaded.record.key)
          if (probe && probe.occupied.length > 0) {
            recordOccupiedDiagnostic(loaded.record.key, probe)
            continue
          }
          if (probe && probe.unmaskedSources.length > 1) {
            recordConflictDiagnostic(loaded.record.key, probe)
            // Auto-recall NEVER selects one or returns multiple active memories for a conflicting key.
            // Same-slot Markdown duplicates are ALSO withheld from `records` in explicit search; callers
            // inspect safe candidates + tokens in `diagnostics.key_conflicts`.
            if (!includeWriteTokens || probe.sameSlotConflict) continue
            if (emittedVerifiedKeys.has(loaded.record.key)) continue
          }
          if (emittedVerifiedKeys.has(loaded.record.key)) continue
          emittedVerifiedKeys.add(loaded.record.key)

          const contentDigest = loaded.meta?.contentDigest
            ?? digestHex(`${src.backend}:${src.project}:${loaded.record.key}:${loaded.record.revision}`)
          const isPrimaryRecord = !src.legacy && !src.crossBackend
          const keyRow = isPrimaryRecord ? ledgerState.generations.get(loaded.record.key) : null
          const generation = isPrimaryRecord && keyRow?.active_generation
            ? keyRow.active_generation
            : null
          creds = this.buildRecordCredentials({
            storeEpoch,
            canonicalProject: scope.project,
            key: loaded.record.key,
            backend: src.backend,
            slotProject: src.project,
            relPath: loaded.meta?.relPath ?? '',
            relPathDigest: loaded.meta?.relPathDigest ?? '',
            isLegacy: Boolean(src.legacy),
            generation,
            revision: loaded.record.revision,
            contentDigest,
            includeWriteTokens,
          })
        }
        if (src.legacy) { legacyMatches++; lastLegacySrc = src }
        records.push({
          ...loaded.record,
          ...(src.crossBackend ? { source_backend: src.backend, cross_backend: true } : {}),
          stale,
          ...creds,
        })
      }

      // Also check exact keys named in query for pending/conflict/occupied diagnostics when not returned.
      if (!prepared.empty && prepared.keys?.size && !ledgerState.degraded) {
        const returnedKeys = new Set(records.map(r => r.key))
        for (const qKey of prepared.keys) {
          if (blockedKeys.has(qKey)) excludedPendingOrIsolated = true
          if (returnedKeys.has(qKey) || blockedKeys.has(qKey)) continue
          const probe = await getProbe(qKey)
          if (!probe) continue
          if (probe.occupied.length > 0 && probe.occupied.some(o => Array.isArray(o.occupied) ? o.occupied.some(e => Boolean(e.relPath)) : Boolean(o.relPath))) {
            recordOccupiedDiagnostic(qKey, probe)
          } else if (probe.unmaskedSources.length > 1) {
            recordConflictDiagnostic(qKey, probe)
          }
        }
      }

      const clean = records.length ? await this.scanner.sanitizeObject(records, signal) : []
      let pendingDegraded = null
      if (pendingOps.length > 0 && (excludedPendingOrIsolated || prepared.empty || clean.length === 0)) {
        if (pendingOps.some(op => op.op_type === 'delete_legacy' || op.op_type === 'delete_primary')) {
          pendingDegraded = 'delete-pending'
        } else if (pendingOps.some(op => op.status === 'OUTCOME_UNKNOWN')) {
          pendingDegraded = 'outcome-unknown'
        } else {
          pendingDegraded = 'operation-pending'
        }
      } else if (blockedKeys.size > 0 && (excludedPendingOrIsolated || prepared.empty || clean.length === 0)) {
        pendingDegraded = 'key-isolated'
      }

      const degraded = diagnostics?.degraded
        ?? pendingDegraded
        ?? (keyConflicts.length ? 'key-conflict' : null)
        ?? (occupiedKeys.length ? 'slot-occupied' : null)
        ?? ledgerState.degraded
        ?? null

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
          ...(pendingSummary.length ? { pending_operations: pendingSummary } : {}),
          ...(blockedKeys.size ? { isolated_keys: [...blockedKeys].sort() } : {}),
          ...(keyConflicts.length ? { key_conflicts: keyConflicts } : {}),
          ...(occupiedKeys.length ? { occupied_keys: occupiedKeys } : {}),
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
    // Screen BEFORE opening or touching any store or ledger so scanner failures perform zero disk access.
    const clean = await this.scanner.sanitizeObject({ title: input.title, summary: input.summary, evidence: input.evidence }, signal)
    const files = await Promise.all(input.files.map(file => fingerprint(scope.checkoutDir, file)))
    signal?.throwIfAborted()

    this.assertRoutingHealthy()
    // Decode and validate token syntax BEFORE opening or creating any store/ledger file.
    const token = input.expected > 0 ? decodeRevisionToken(input.expectedToken) : null
    if (input.expected > 0 && !token) {
      throw conflictError('Invalid or malformed expected_revision_token; search the key again')
    }
    const sourceTokenDigest = input.expectedToken ? digestHex(input.expectedToken) : null
    const requireExistingLedger = Boolean(token && token.storeEpoch !== PRE_LEDGER_EPOCH)

    const store = this.storeFor(scope)
    // Ensure Markdown vault exists before creating any ledger file.
    if (store.kind === 'markdown' && typeof store.vaultRoot === 'function') {
      await store.vaultRoot()
    }
    const { primaryBackend, primaryStoreDigest, primaryStorePath } = this.primaryStoreIdentity(store)
    const projectDigest = digestHex(scope.project)
    const lp = this.ledgerPath(scope.project)

    // Pre-build Markdown payload before acquiring the ledger lock (scanner runs outside transaction).
    const updatedAt = Date.now()
    const mdPrepared = store.kind === 'markdown'
      ? await store.prepareSave(scope.project, { ...input, ...clean }, files, sourceSession, updatedAt, signal)
      : null

    // --- TX 1: Prepare intent (short ledger BEGIN IMMEDIATE) ---
    const tx1Result = await withLedgerWriteTransaction({
      ledgerPath: lp,
      projectDigest,
      primaryBackend,
      primaryStoreDigest,
      storePath: primaryStorePath,
      canonicalProject: scope.project,
      stateDir: this.effectiveStateDir(),
      busyTimeoutMs: this.lockTimeoutMs,
      requireExisting: requireExistingLedger,
      signal,
      queue: this.ledgerQueue,
    }, async tx => {
      const meta = tx.getMeta()

      // 1. If caller supplied an existing operation_id, enforce idempotency and parameter immutability.
      if (input.operationId) {
        const existingOp = tx.getOperation(input.operationId)
        if (existingOp) {
          const expectedReqDigest = makeSaveRequestDigest({
            opType: existingOp.op_type,
            key: input.key,
            input: { ...input, ...clean },
            files,
            sourceTokenDigest,
            conflictResolution: input.conflictResolution,
          })
          if (existingOp.key !== input.key || existingOp.request_digest !== expectedReqDigest) {
            throw conflictError('operation_id already registered for different parameters or source', 'OPERATION_CONFLICT')
          }
          if (existingOp.status === 'COMMITTED') {
            return { done: true, receipt: this.receiptForCommittedOp(existingOp, meta, scope, store) }
          }
          if (existingOp.status === 'NOT_APPLIED') {
            throw conflictError('operation_id was already rolled back as NOT_APPLIED; inspect state and issue a new write', 'OPERATION_NOT_APPLIED', { operation_id: existingOp.op_id })
          }
          if (existingOp.status === 'OUTCOME_UNKNOWN') {
            throw unknownOutcomeError('Operation outcome is unknown; inspect status before retrying', existingOp.op_id)
          }
          // Pending (`PREPARED` or `COMMITTED_PENDING`): reconcile / resume in Tx 2.
          return { done: false, resumeOpId: existingOp.op_id, op: existingOp, mdPrepared }
        }
      }

      // 2. Check for any pending or isolated state on this key.
      const keyState = tx.getKeyState(input.key)
      if (keyState?.status === 'isolated') {
        throw unknownOutcomeError(`Key is isolated (${keyState.isolation_reason || 'manual-check-required'})`, keyState.last_op_id || null, 'KEY_ISOLATED')
      }
      const pendingOp = tx.getPendingOpForKey(input.key)
      let reconciledPending = false
      if (pendingOp) {
        if (pendingOp.op_type === 'delete_legacy' || pendingOp.op_type === 'delete_primary') {
          throw conflictError('Key has a pending delete operation; complete or reconcile deletion first', 'OPERATION_PENDING', { operation_id: pendingOp.op_id })
        }
        if (pendingOp.status === 'OUTCOME_UNKNOWN') {
          throw unknownOutcomeError('Key has an unresolved operation with unknown outcome', pendingOp.op_id)
        }
        // Reconcile the crashed write intent inside this transaction before evaluating the new save.
        const rec = await this.reconcileOpInTx(tx, pendingOp, scope, store, signal)
        reconciledPending = true
        if (rec.resolution === 'PRE_STATE' || rec.resolution === 'MOVED_PRE_STATE') {
          tx.updateOpStatus(pendingOp.op_id, 'NOT_APPLIED', {
            resultCode: 'NOT_APPLIED',
            resultObj: { operation_id: pendingOp.op_id, key: pendingOp.key, outcome: 'NOT_APPLIED' },
          })
        } else if (rec.resolution === 'COMMITTED_PENDING') {
          return {
            _commitAndThrow: conflictError(
              'Previous write is still pending cleanup reconciliation; reconcile the pending operation first',
              'OPERATION_PENDING',
              { operation_id: pendingOp.op_id },
            ),
          }
        } else if (rec.resolution === 'OUTCOME_UNKNOWN') {
          return { _commitAndThrow: unknownOutcomeError('Previous operation outcome could not be verified; key isolated', pendingOp.op_id) }
        }
      }

      const failSave = err => reconciledPending ? { _commitAndThrow: err } : (() => { throw err })()

      const freshKeyState = tx.getKeyState(input.key)
      const ledgerMasks = tx.getMasksForKey(input.key)
      const probe = await this.probeKeyAcrossRepo(scope, input.key, { primaryStore: store, ledgerMasks, signal })

      if (probe.occupied.length > 0) {
        const reason = probe.occupied[0].reason
        const msg = reason === 'SYMLINK_FORBIDDEN'
          ? 'Knowledge directory or file cannot be a symbolic link (SYMLINK_FORBIDDEN)'
          : `Key slot is occupied or unreadable (${reason})`
        return failSave(conflictError(msg, 'SLOT_OCCUPIED'))
      }

      let opType
      let matched = null
      let maskTargets = []
      let targetRevision
      let targetPreRevision = 0
      let targetPreContentDigest = null
      let targetRelPath = store.kind === 'markdown' ? store.defaultFactRelPath(input.key) : null
      let sqlPrepared = null
      const opId = input.operationId || `op_${randomUUID().replace(/-/g, '')}`

      if (input.expected === 0) {
        if (probe.unmaskedSources.length > 1) {
          return failSave(conflictError('Key has conflicting copies across files, backends or worktrees; resolve conflict explicitly', 'KEY_CONFLICT'))
        }
        if (probe.unmaskedSources.length === 1) {
          const existing = probe.unmaskedSources[0]
          if (existing.isLegacy || existing.backend !== store.kind) {
            return failSave(conflictError('Key already exists in another worktree or backend; search and migrate with its current revision_token', 'REVISION_CONFLICT'))
          }
          return failSave(conflictError(`Memory revision changed; search it again before replacing it (current ${existing.revision})`, 'REVISION_CONFLICT'))
        }
        if (probe.maskedByV1Only.length > 0 && !freshKeyState) {
          return failSave(conflictError('Beta 1 tombstone exists for legacy copies without operation history; manual confirmation required', 'AMBIGUOUS_LEGACY_STATE'))
        }
        opType = 'create'
        targetRevision = store.kind === 'sqlite' ? 1 : mdPrepared.revision
      } else {
        if (probe.unmaskedSources.length === 0) {
          return failSave(conflictError('Memory missing; positive expected_revision cannot create a new record'))
        }
        if (probe.unmaskedSources.length > 1 && input.conflictResolution !== 'select_source') {
          return failSave(conflictError('Key has conflicting copies across files, backends or worktrees; specify explicit source selection after inspection', 'KEY_CONFLICT'))
        }
        matched = probe.unmaskedSources.find(src => {
          if (
            src.backend !== token.backend
            || digestHex(src.project) !== token.slotDigest
            || Boolean(src.isLegacy) !== token.legacy
            || src.revision !== token.revision
            || src.contentDigest !== token.contentDigest
          ) return false
          if (src.backend === 'markdown') {
            const srcRelDigest = src.relPathDigest || digestHex(src.relPath || `facts/${input.key}.md`)
            if (token.relPathDigest) return srcRelDigest === token.relPathDigest
            return (src.relPath || `facts/${input.key}.md`) === `facts/${input.key}.md`
          }
          return true
        })
        try {
          this.validateTokenAgainstState({
            token,
            canonicalProject: scope.project,
            key: input.key,
            expectedRevision: input.expected,
            meta,
            keyState: freshKeyState,
            matchedSlot: matched,
            sameSlotConflict: probe.sameSlotConflict,
          })
        } catch (err) {
          return failSave(err)
        }

        const isMigration = matched.isLegacy || matched.backend !== store.kind
        opType = isMigration ? 'migrate' : 'update'
        if (isMigration) {
          if (probe.primarySlot.state === 'present') {
            if (input.conflictResolution !== 'select_source') {
              return failSave(conflictError('Canonical primary record already exists alongside legacy source', 'KEY_CONFLICT'))
            }
            opType = 'update'
            targetRevision = store.kind === 'sqlite' ? probe.primarySlot.revision + 1 : mdPrepared.revision
            targetPreRevision = probe.primarySlot.revision
            targetPreContentDigest = probe.primarySlot.contentDigest
            if (store.kind === 'markdown' && probe.primarySlot.relPath) {
              targetRelPath = probe.primarySlot.relPath
            }
          } else if (probe.primarySlot.state === 'conflict' && store.kind === 'markdown') {
            if (input.conflictResolution !== 'select_source') {
              return failSave(conflictError('Canonical primary store has conflicting duplicate notes', 'KEY_CONFLICT'))
            }
            opType = 'create'
            targetRevision = mdPrepared.revision
            let dupIdx = 0
            for (const cand of probe.primarySlot.candidates) {
              maskTargets.push({
                kind: 'disambiguate_md',
                relPath: cand.relPath,
                contentDigest: cand.contentDigest,
                trashSlot: `${opId}-dup-${dupIdx++}-${input.key}.md`,
              })
            }
          } else {
            targetRevision = store.kind === 'sqlite' ? 1 : mdPrepared.revision
          }
          for (const src of probe.unmaskedSources) {
            if (!src.isLegacy && src.backend === store.kind) continue
            maskTargets.push({
              key: input.key,
              sourceBackend: src.backend,
              sourceSlotDigest: digestHex(src.project),
              sourceContentDigest: src.contentDigest,
              reason: probe.unmaskedSources.length > 1 ? 'conflict_resolved' : 'migrated',
            })
          }
        } else {
          targetRevision = store.kind === 'sqlite' ? matched.revision + 1 : mdPrepared.revision
          targetPreRevision = matched.revision
          targetPreContentDigest = matched.contentDigest
          if (store.kind === 'markdown') {
            targetRelPath = matched.relPath || store.defaultFactRelPath(input.key)
          }
          let dupIdx = 0
          for (const src of probe.unmaskedSources) {
            if (!src.isLegacy && src.backend === store.kind) {
              // Archive any non-selected same-slot Markdown duplicate to recoverable trash!
              if (store.kind === 'markdown' && src.relPath && src.relPath !== targetRelPath) {
                maskTargets.push({
                  kind: 'disambiguate_md',
                  relPath: src.relPath,
                  contentDigest: src.contentDigest,
                  trashSlot: `${opId}-dup-${dupIdx++}-${input.key}.md`,
                })
              }
              continue
            }
            maskTargets.push({
              key: input.key,
              sourceBackend: src.backend,
              sourceSlotDigest: digestHex(src.project),
              sourceContentDigest: src.contentDigest,
              reason: 'conflict_resolved',
            })
          }
        }
      }

      if (this.onLedgerPhase) {
        await this.onLedgerPhase('before-prepare', { opType, project: scope.project, key: input.key })
      }

      const targetGeneration = tx.allocateGeneration()
      if (store.kind === 'sqlite') {
        sqlPrepared = store.prepareSave(scope.project, { ...input, ...clean }, files, sourceSession, updatedAt, targetRevision)
      }
      const targetContentDigest = store.kind === 'sqlite' ? sqlPrepared.contentDigest : mdPrepared.contentDigest
      const targetFtsDigest = store.kind === 'sqlite' ? sqlPrepared.ftsDigest : null
      const tempSlot = store.kind === 'markdown' ? `${basename(targetRelPath || `${input.key}.md`)}.${opId}.tmp` : null
      const historySlot = store.kind === 'markdown' && opType === 'update' ? `${updatedAt}-${opId}.md` : null
      const requestDigest = makeSaveRequestDigest({
        opType,
        key: input.key,
        input: { ...input, ...clean },
        files,
        sourceTokenDigest,
        conflictResolution: input.conflictResolution,
      })

      const op = tx.insertPreparedOp({
        opId,
        key: input.key,
        opType,
        requestDigest,
        sourceBackend: matched ? matched.backend : null,
        sourceSlotDigest: matched ? digestHex(matched.project) : null,
        sourceIsLegacy: Boolean(matched?.isLegacy),
        sourceGeneration: token ? token.generation : null,
        sourceRevision: matched ? matched.revision : 0,
        sourceContentDigest: matched ? matched.contentDigest : null,
        sourceRowId: matched?.rowId ?? null,
        sourceTokenDigest,
        sourceSession: sourceSession ?? '',
        sourceRelPath: matched?.relPath ?? null,
        targetBackend: store.kind,
        targetSlotDigest: projectDigest,
        targetGeneration,
        targetRevision,
        targetUpdatedAt: updatedAt,
        targetContentDigest,
        targetFtsDigest,
        targetPreRevision,
        targetPreContentDigest,
        targetRelPath,
        tempSlot,
        trashSlot: null,
        historySlot,
        maskTargets,
      })

      return {
        done: false,
        opId,
        op,
        opType,
        matched,
        primarySlot: probe.primarySlot,
        sqlPrepared,
        mdPrepared,
        maskTargets,
        storeEpoch: meta.store_epoch,
      }
    })

    if (tx1Result.done) return tx1Result.receipt

    if (this.onLedgerPhase) {
      await this.onLedgerPhase('after-prepare-before-publish', {
        opId: tx1Result.opId ?? tx1Result.resumeOpId,
        project: scope.project,
        key: input.key,
      })
    }

    // --- TX 2: Claim PREPARED op under ledger BEGIN IMMEDIATE -> Backend atomic publish -> Finalize ---
    const opId = tx1Result.opId ?? tx1Result.resumeOpId
    let publishedBackendResult = null
    let finalizedReceipt = null

    try {
      finalizedReceipt = await withLedgerWriteTransaction({
        ledgerPath: lp,
        projectDigest,
        primaryBackend,
        primaryStoreDigest,
        storePath: primaryStorePath,
        canonicalProject: scope.project,
        stateDir: this.effectiveStateDir(),
        busyTimeoutMs: this.lockTimeoutMs,
        requireExisting: true,
        signal,
        queue: this.ledgerQueue,
      }, async tx => {
        const meta = tx.getMeta()
        const op = tx.getOperation(opId)
        if (!op) throw conflictError('Prepared operation disappeared from ledger', 'OPERATION_NOT_FOUND')
        if (op.status === 'COMMITTED') {
          return this.receiptForCommittedOp(op, meta, scope, store)
        }
        if (op.status === 'NOT_APPLIED') {
          throw conflictError('Operation was cancelled before publish', 'OPERATION_NOT_APPLIED', { operation_id: opId })
        }
        if (op.status === 'OUTCOME_UNKNOWN') {
          throw unknownOutcomeError('Operation outcome is unknown; inspect status before retrying', opId)
        }

        // Reconcile first (handles resuming a crashed PREPARED op that may ALREADY be published!).
        const rec = await this.reconcileOpInTx(tx, op, scope, store, signal)
        if (rec.resolution === 'COMMITTED' || rec.resolution === 'COMMITTED_PENDING') {
          return rec.receipt
        }
        if (rec.resolution === 'MOVED_PRE_STATE') {
          tx.updateOpStatus(opId, 'NOT_APPLIED', { resultCode: 'NOT_APPLIED', errorCode: 'REVISION_CONFLICT' })
          return { _commitAndThrow: conflictError('Memory physical file location changed before publish; search the key again', 'REVISION_CONFLICT') }
        }
        if (rec.resolution === 'OUTCOME_UNKNOWN') {
          return { _commitAndThrow: unknownOutcomeError('Target state changed unexpectedly during recovery; preserved without overwrite', opId) }
        }

        // Confirmed PRE_STATE: execute atomic backend publish while holding ledger BEGIN IMMEDIATE lock!
        const allMaskEntries = safeParseJson(op.mask_targets_json) ?? []
        const maskTargets = allMaskEntries.filter(m => m.kind !== 'disambiguate_md')
        const disambiguateMdTargets = allMaskEntries.filter(m => m.kind === 'disambiguate_md')
        const effectiveUpdatedAt = Number.isSafeInteger(op.target_updated_at) ? op.target_updated_at : updatedAt
        const effectiveSession = op.source_session !== null && op.source_session !== undefined ? op.source_session : sourceSession
        const expectAbsent = op.op_type === 'create' || op.op_type === 'migrate'
        const expectedForStore = expectAbsent
          ? 0
          : (Number.isSafeInteger(op.target_pre_revision) ? op.target_pre_revision : (tx1Result.primarySlot?.revision ?? op.source_revision))
        const expectedPreDigest = expectAbsent
          ? null
          : (op.target_pre_content_digest ?? tx1Result.primarySlot?.contentDigest ?? op.source_content_digest)
        const isNonPrimarySource = Boolean(op.source_backend && (op.source_is_legacy || op.source_backend !== store.kind))
        const disambiguatedTrash = []
        let saved
        try {
          let nonPrimarySourcePath = null
          if (isNonPrimarySource && op.source_slot_digest) {
            if (digestHex(scope.project) === op.source_slot_digest) {
              nonPrimarySourcePath = scope.project
            } else {
              const wtPaths = await this.discoverVerifiedWorktrees(scope)
              if (scope.checkoutDir && scope.checkoutDir !== scope.project && !wtPaths.includes(scope.checkoutDir)) {
                wtPaths.push(scope.checkoutDir)
              }
              nonPrimarySourcePath = wtPaths.find(p => digestHex(p) === op.source_slot_digest) ?? null
            }
            if (!nonPrimarySourcePath) {
              throw conflictError('Selected source slot cannot be verified before publish', 'REVISION_CONFLICT')
            }
          }

          if (store.kind === 'sqlite') {
            let legacyVerify = null
            if (isNonPrimarySource && op.source_backend === 'sqlite' && nonPrimarySourcePath) {
              legacyVerify = {
                project: nonPrimarySourcePath,
                key: op.key,
                revision: op.source_revision,
                contentDigest: op.source_content_digest,
              }
            } else if (isNonPrimarySource && nonPrimarySourcePath) {
              const otherStore = this.probeStoreForBackend(op.source_backend, store)
              const srcInspected = otherStore ? await otherStore.inspectKey(nonPrimarySourcePath, op.key, { signal }) : null
              const srcCand = srcInspected?.state === 'conflict' && op.source_rel_path
                ? srcInspected.candidates.find(c => c.relPath === op.source_rel_path)
                : (srcInspected?.state === 'present' ? srcInspected : null)
              if (!srcCand || srcCand.contentDigest !== op.source_content_digest || srcCand.revision !== op.source_revision) {
                throw conflictError('Selected source record changed before publish; search the key again', 'REVISION_CONFLICT')
              }
            }
            const sqlCheck = store.prepareSave(scope.project, { ...input, ...clean }, files, effectiveSession, effectiveUpdatedAt, op.target_revision)
            if (sqlCheck.contentDigest !== op.target_content_digest || sqlCheck.ftsDigest !== op.target_fts_digest) {
              throw conflictError('Resumed operation parameters do not match prepared digest', 'OPERATION_CONFLICT')
            }
            saved = await store.save(scope.project, { ...input, ...clean, expected: expectedForStore }, files, effectiveSession, signal, {
              updatedAt: effectiveUpdatedAt,
              targetRevision: op.target_revision,
              expectAbsent,
              expectedContentDigest: expectedPreDigest,
              legacyVerify,
            })
          } else {
            if (isNonPrimarySource && nonPrimarySourcePath) {
              const srcStore = this.probeStoreForBackend(op.source_backend, store)
              const srcInspected = srcStore ? await srcStore.inspectKey(nonPrimarySourcePath, op.key, { signal }) : null
              const srcCand = srcInspected?.state === 'conflict' && op.source_rel_path
                ? srcInspected.candidates.find(c => c.relPath === op.source_rel_path)
                : (srcInspected?.state === 'present' ? srcInspected : null)
              if (!srcCand || srcCand.contentDigest !== op.source_content_digest || srcCand.revision !== op.source_revision) {
                throw conflictError('Selected source record changed before publish; search the key again', 'REVISION_CONFLICT')
              }
            }
            // Re-verify live Markdown logical-key layout right before publish to catch external renames or copies.
            const liveMd = await store.inspectKey(scope.project, op.key, { signal })
            if (liveMd.state === 'occupied') {
              throw conflictError(`Key slot is occupied or unreadable (${liveMd.reason})`, 'SLOT_OCCUPIED')
            }
            if (disambiguateMdTargets.length > 0) {
              // Verify all non-selected duplicates first, then archive them safely out of active scope into trash.
              for (const dup of disambiguateMdTargets) {
                const archived = await store.archiveDuplicateToTrash(scope.project, op.key, dup.relPath, dup.contentDigest, dup.trashSlot, { onDeletePhase: this.onDeletePhase })
                disambiguatedTrash.push(archived.recoverable_at)
              }
              const postArchive = await store.inspectKey(scope.project, op.key, { signal })
              if (postArchive.state === 'occupied' || postArchive.state === 'conflict') {
                throw conflictError('Additional conflicting Markdown files appeared during disambiguation; search again', 'KEY_CONFLICT')
              }
              if (expectAbsent && postArchive.state !== 'absent') {
                throw conflictError('Memory changed during disambiguation; search again', 'REVISION_CONFLICT')
              }
              if (!expectAbsent && (postArchive.state !== 'present' || postArchive.relPath !== (op.target_rel_path || store.defaultFactRelPath(op.key)))) {
                throw conflictError('Selected Markdown file moved or changed before publish; search again', 'REVISION_CONFLICT')
              }
            } else {
              if (liveMd.state === 'conflict') {
                throw conflictError('Conflicting duplicate Markdown note appeared before publish; search again', 'KEY_CONFLICT')
              }
              if (expectAbsent && liveMd.state !== 'absent') {
                throw conflictError('Memory already exists at another filename; search again before replacing it', 'REVISION_CONFLICT')
              }
              if (!expectAbsent && (liveMd.state !== 'present' || liveMd.relPath !== (op.target_rel_path || store.defaultFactRelPath(op.key)))) {
                throw conflictError('Memory physical file location changed before publish; search again', 'REVISION_CONFLICT')
              }
            }
            const prep = tx1Result.mdPrepared
              && tx1Result.mdPrepared.updatedAt === effectiveUpdatedAt
              && tx1Result.mdPrepared.contentDigest === op.target_content_digest
              ? tx1Result.mdPrepared
              : await store.prepareSave(scope.project, { ...input, ...clean }, files, effectiveSession, effectiveUpdatedAt, signal)
            if (prep.contentDigest !== op.target_content_digest) {
              throw conflictError('Resumed operation parameters do not match prepared digest', 'OPERATION_CONFLICT')
            }
            saved = await store.publishPreparedSave(scope.project, prep, {
              expected: expectedForStore,
              expectAbsent,
              expectedContentDigest: expectedPreDigest,
              targetRelPath: op.target_rel_path || null,
              tempSlot: op.temp_slot,
              historySlot: op.history_slot,
              coordinatedByLedger: true,
              signal,
            })
          }
        } catch (backendErr) {
          if (backendErr?.outcome === 'NOT_APPLIED' || backendErr?.code === 'REVISION_CONFLICT' || backendErr?.code === 'KEY_CONFLICT' || backendErr?.code === 'SLOT_OCCUPIED' || backendErr?.code === 'STORE_BUSY') {
            tx.updateOpStatus(opId, 'NOT_APPLIED', { resultCode: 'NOT_APPLIED', errorCode: errorCode(backendErr) })
            return { _commitAndThrow: backendErr }
          }
          // Check whether backend actually published despite throwing!
          const afterCheck = await this.reconcileOpInTx(tx, op, scope, store, signal)
          if (afterCheck.resolution === 'PRE_STATE') {
            tx.updateOpStatus(opId, 'NOT_APPLIED', { resultCode: 'NOT_APPLIED', errorCode: errorCode(backendErr) })
            return { _commitAndThrow: Object.assign(backendErr, { outcome: 'NOT_APPLIED', operation_id: opId }) }
          }
          if (afterCheck.resolution === 'COMMITTED' || afterCheck.resolution === 'COMMITTED_PENDING') {
            return afterCheck.receipt
          }
          return { _commitAndThrow: unknownOutcomeError('Backend write error left outcome unverifiable', opId) }
        }

        // Backend publish succeeded! Record exact published info before ledger finalization.
        const actualContentDigest = saved.content_digest ?? op.target_content_digest
        const actualRevision = saved.revision
        const actualRelPath = saved.rel_path ?? op.target_rel_path ?? ''
        const creds = this.buildRecordCredentials({
          storeEpoch: meta.store_epoch,
          canonicalProject: scope.project,
          key: op.key,
          backend: store.kind,
          slotProject: scope.project,
          relPath: actualRelPath,
          isLegacy: false,
          generation: op.target_generation,
          revision: actualRevision,
          contentDigest: actualContentDigest,
          includeWriteTokens: true,
        })
        publishedBackendResult = {
          ...saved,
          ...creds,
          generation: op.target_generation,
          operation_id: opId,
          ...(disambiguatedTrash.length ? { disambiguated_to_trash: disambiguatedTrash } : {}),
        }

        if (this.onLedgerPhase) {
          await this.onLedgerPhase('after-publish-before-finalize', { opId, project: scope.project, key: op.key })
        }

        tx.setKeyState({
          key: op.key,
          activeGeneration: op.target_generation,
          status: 'active',
          backend: store.kind,
          slotDigest: projectDigest,
          revision: actualRevision,
          contentDigest: actualContentDigest,
          lastOpId: opId,
        })
        for (const m of maskTargets) {
          tx.upsertMask({ ...m, opId, targetGeneration: op.target_generation })
        }
        const finalOutcome = saved.cleanup_warning ? 'COMMITTED_PENDING' : 'COMMITTED'
        const safeReceipt = {
          operation_id: opId,
          outcome: finalOutcome,
          key: op.key,
          revision: actualRevision,
          generation: op.target_generation,
          updated_at: saved.updated_at,
          ...(actualRelPath ? { rel_path: actualRelPath } : {}),
          ...(saved.cleanup_warning ? { warning: saved.cleanup_warning } : {}),
        }
        tx.updateOpStatus(opId, finalOutcome, { resultCode: finalOutcome, resultObj: safeReceipt })

        return {
          ...publishedBackendResult,
          outcome: finalOutcome,
          written: true,
          ...(saved.cleanup_warning ? { warning: saved.cleanup_warning } : {}),
        }
      })
    } catch (error) {
      // If backend publish ALREADY succeeded and only ledger finalization failed, NEVER report as NOT_APPLIED!
      if (publishedBackendResult) {
        return {
          ...publishedBackendResult,
          outcome: 'COMMITTED_PENDING',
          written: true,
          warning: `Committed to storage; ledger finalization pending reconciliation (${errorCode(error)})`,
        }
      }
      throw error
    }

    if (this.onLedgerPhase) {
      await this.onLedgerPhase('after-finalize-before-return', { opId, project: scope.project, key: input.key })
    }

    // Optional post-commit cleanup / derived index hook: failure here MUST NOT masquerade as NOT_APPLIED!
    if (this.onPostCommitCleanup) {
      try {
        await this.onPostCommitCleanup({ opId, project: scope.project, key: input.key, backend: store.kind })
      } catch (cleanupErr) {
        return {
          ...finalizedReceipt,
          outcome: 'COMMITTED_PENDING',
          written: true,
          warning: `Committed to storage; post-commit index or cleanup failed (${errorCode(cleanupErr)})`,
        }
      }
    }

    return finalizedReceipt
  }

  /** Execute physical deletion + finalize ledger inside an active Tx 2 `BEGIN IMMEDIATE`. */
  async #executeDeleteBodyInTx(tx, op, rec, scope, signal, tracker = null) {
    const { sourceStore, sourceProjectPath } = rec
    let removedResult = null
    if (op.source_backend === 'sqlite') {
      removedResult = await sourceStore.forget(sourceProjectPath, op.key, op.source_revision, signal, {
        expectedContentDigest: op.source_content_digest,
        expectedRowId: op.source_rowid,
        onDeletePhase: this.onDeletePhase,
      })
    } else if (rec.resolution === 'BOTH_PRESENT_VERIFIED') {
      // Cross-volume recovery: trash copy verified intact; remove ONLY the verified source.
      await sourceStore.removeVerifiedSource(sourceProjectPath, op.key, op.source_content_digest, op.source_rel_path || null)
      await sourceStore.cleanupTrashTemp(op.trash_slot)
      removedResult = { forgotten: op.key, recoverable_at: rec.trash.path, trash_slot: op.trash_slot }
    } else {
      removedResult = await sourceStore.forget(sourceProjectPath, op.key, op.source_revision, signal, {
        expectedContentDigest: op.source_content_digest,
        sourceRelPath: op.source_rel_path || null,
        trashSlot: op.trash_slot,
        coordinatedByLedger: true,
        onDeletePhase: this.onDeletePhase,
      })
    }
    if (tracker) tracker.removalCompleted = true

    if (this.onDeletePhase) {
      await this.onDeletePhase('after-remove-before-finalize', {
        opId: op.op_id,
        project: sourceProjectPath,
        key: op.key,
        legacy: op.op_type === 'delete_legacy',
      })
    }

    const primaryStore = this.storeFor(scope)
    const afterProbe = await this.probeKeyAcrossRepo(scope, op.key, {
      primaryStore,
      ledgerMasks: tx.getMasksForKey(op.key),
      signal,
    }).catch(() => null)
    const remainingCopies = afterProbe ? afterProbe.unmaskedSources.length : 0

    if (op.op_type === 'delete_primary') {
      if (remainingCopies === 0) {
        tx.setKeyState({
          key: op.key,
          activeGeneration: null,
          status: 'deleted',
          backend: op.source_backend,
          slotDigest: op.source_slot_digest,
          revision: null,
          contentDigest: null,
          lastOpId: op.op_id,
        })
      }
    } else if (remainingCopies === 0 || !afterProbe?.unmaskedSources.some(s => s.backend === op.source_backend && digestHex(s.project) === op.source_slot_digest)) {
      tx.upsertMask({
        key: op.key,
        sourceBackend: op.source_backend,
        sourceSlotDigest: op.source_slot_digest,
        sourceContentDigest: op.source_content_digest,
        reason: 'deleted',
        opId: op.op_id,
      })
    }
    const partialInfo = remainingCopies > 0
      ? { partial_removal: true, key_still_present: true, remaining_copies: remainingCopies }
      : {}
    const safeReceipt = {
      forgotten: op.key,
      operation_id: op.op_id,
      outcome: 'COMMITTED',
      ...(op.trash_slot ? { recoverable_slot: op.trash_slot } : {}),
      ...partialInfo,
    }
    tx.updateOpStatus(op.op_id, 'COMMITTED', { resultCode: 'COMMITTED', resultObj: safeReceipt })

    return {
      ...removedResult,
      ...partialInfo,
      operation_id: op.op_id,
      outcome: 'COMMITTED',
    }
  }

  async forget(scopeOrProject, keyOrArgs, revisionOrSignal, tokenOrOptions = null, maybeSignal = null, maybeActor = null) {
    const parsed = parseForgetInvocation(keyOrArgs, revisionOrSignal, tokenOrOptions, maybeSignal, maybeActor)
    const scope = normalizeScope(scopeOrProject)
    assertWriteAllowed({ scope, actor: parsed.actor, policy: this.policy(), kind: 'forget', configurationError: this.configurationError })
    const validated = validateForget(parsed.key, parsed.revision, parsed.options)
    // Fail closed BEFORE opening any store or ledger.
    await this.scanner.sanitize(validated.key, parsed.signal, false)
    this.assertRoutingHealthy()
    // Decode and validate token syntax BEFORE opening or creating any store/ledger file.
    const token = decodeRevisionToken(validated.expectedToken)
    if (!token) {
      throw conflictError('Invalid or malformed expected_revision_token; search the key again')
    }
    const sourceTokenDigest = digestHex(validated.expectedToken)
    const requireExistingLedger = token.storeEpoch !== PRE_LEDGER_EPOCH

    const primaryStore = this.storeFor(scope)
    if (primaryStore.kind === 'markdown' && typeof primaryStore.vaultRoot === 'function') {
      await primaryStore.vaultRoot()
    }
    const { primaryBackend, primaryStoreDigest, primaryStorePath } = this.primaryStoreIdentity(primaryStore)
    const projectDigest = digestHex(scope.project)
    const lp = this.ledgerPath(scope.project)

    // Guard against retrying a Markdown delete when trash evidence exists but the ledger is gone.
    if (!requireExistingLedger && validated.operationId && token.backend === 'markdown') {
      let ledgerExists = false
      try { lstatSync(lp); ledgerExists = true } catch { ledgerExists = false }
      if (!ledgerExists) {
        const mdStore = this.probeStoreForBackend('markdown', primaryStore)
        if (mdStore && typeof mdStore.inspectTrashSlot === 'function') {
          const trashCheck = await mdStore.inspectTrashSlot(`${validated.operationId}-${validated.key}.md`)
          if (trashCheck.state !== 'absent') {
            throw Object.assign(
              new MemoryUnavailable('Operation ledger is missing while deterministic delete trash exists; restore stateDir before retrying', 'LEDGER_MISSING'),
              { outcome: 'NOT_APPLIED' },
            )
          }
        }
      }
    }

    const requestDigest = makeDeleteRequestDigest({
      key: validated.key,
      revision: validated.revision,
      sourceTokenDigest,
      conflictResolution: validated.conflictResolution,
    })

    // --- TX 1: Lookup existing delete op OR prepare & persist hidden intent ---
    const tx1Result = await withLedgerWriteTransaction({
      ledgerPath: lp,
      projectDigest,
      primaryBackend,
      primaryStoreDigest,
      storePath: primaryStorePath,
      canonicalProject: scope.project,
      stateDir: this.effectiveStateDir(),
      busyTimeoutMs: this.lockTimeoutMs,
      requireExisting: requireExistingLedger,
      signal: parsed.signal,
      queue: this.ledgerQueue,
    }, async tx => {
      const meta = tx.getMeta()

      // 1. Check explicit operation_id first.
      if (validated.operationId) {
        const existingOp = tx.getOperation(validated.operationId)
        if (existingOp) {
          if (existingOp.key !== validated.key || existingOp.request_digest !== requestDigest) {
            throw conflictError('operation_id already registered for different parameters or source', 'OPERATION_CONFLICT')
          }
          if (existingOp.status === 'COMMITTED') {
            return { done: true, receipt: this.receiptForCommittedOp(existingOp, meta, scope, primaryStore) }
          }
          if (existingOp.status === 'OUTCOME_UNKNOWN') {
            throw unknownOutcomeError('Delete operation outcome is unknown; inspect status before retrying', existingOp.op_id)
          }
          if (existingOp.status === 'NOT_APPLIED') {
            throw conflictError('Delete operation was not applied', 'OPERATION_NOT_APPLIED', { operation_id: existingOp.op_id })
          }
          return { done: false, opId: existingOp.op_id, op: existingOp, resumed: true }
        }
      }

      // 2. Check existing delete intent matching this exact token (allows retrying hidden legacy delete!).
      const byToken = tx.findDeleteOpByTokenDigest(validated.key, sourceTokenDigest)
      if (byToken) {
        if (byToken.status === 'PREPARED' || byToken.status === 'COMMITTED_PENDING') {
          return { done: false, opId: byToken.op_id, op: byToken, resumed: true }
        }
        if (byToken.status === 'OUTCOME_UNKNOWN') {
          throw unknownOutcomeError('Delete operation outcome is unknown; manual check required', byToken.op_id)
        }
        if (byToken.status === 'COMMITTED') {
          // Confirm idempotently ONLY if no newer active record exists for this key!
          const curKeyState = tx.getKeyState(validated.key)
          const curMasks = tx.getMasksForKey(validated.key)
          const curProbe = await this.probeKeyAcrossRepo(scope, validated.key, { primaryStore, ledgerMasks: curMasks, signal: parsed.signal })
          const newerActive = curProbe.unmaskedSources.length > 0 || Boolean(curKeyState?.active_generation)
          if (newerActive) {
            throw conflictError('A newer generation exists for this key; old delete token cannot apply')
          }
          if (!curKeyState || curKeyState.last_op_id === byToken.op_id || byToken.op_type === 'delete_legacy') {
            return { done: true, receipt: this.receiptForCommittedOp(byToken, meta, scope, primaryStore) }
          }
          throw conflictError('Memory missing or revision changed; search it again')
        }
      }

      // 3. Check if key is isolated or has another pending operation.
      const keyState = tx.getKeyState(validated.key)
      if (keyState?.status === 'isolated') {
        throw unknownOutcomeError(`Key is isolated (${keyState.isolation_reason || 'manual-check-required'})`, keyState.last_op_id || null, 'KEY_ISOLATED')
      }
      const pendingOp = tx.getPendingOpForKey(validated.key)
      if (pendingOp) {
        throw conflictError('Another operation is pending on this key; reconcile it first', 'OPERATION_PENDING', { operation_id: pendingOp.op_id })
      }

      const ledgerMasks = tx.getMasksForKey(validated.key)
      const probe = await this.probeKeyAcrossRepo(scope, validated.key, { primaryStore, ledgerMasks, signal: parsed.signal })
      if (probe.occupied.length > 0) {
        const reason = probe.occupied[0].reason
        const msg = reason === 'SYMLINK_FORBIDDEN'
          ? 'Knowledge directory or file cannot be a symbolic link (SYMLINK_FORBIDDEN)'
          : `Key slot is occupied or unreadable (${reason})`
        throw conflictError(msg, 'SLOT_OCCUPIED')
      }
      if (probe.unmaskedSources.length === 0) {
        if (probe.maskedByV1Only.length > 0) {
          throw conflictError('Legacy copy is suppressed by an unowned Beta 1 tombstone; refusing automatic deletion', 'AMBIGUOUS_LEGACY_STATE')
        }
        throw conflictError('Memory missing or revision changed; search it again')
      }
      if (probe.unmaskedSources.length > 1 && validated.conflictResolution !== 'select_source') {
        throw conflictError('Key has conflicting copies across files, backends or worktrees; specify explicit source selection after inspection', 'KEY_CONFLICT')
      }
      const matched = probe.unmaskedSources.find(src => {
        if (
          src.backend !== token.backend
          || digestHex(src.project) !== token.slotDigest
          || Boolean(src.isLegacy) !== token.legacy
          || src.revision !== token.revision
          || src.contentDigest !== token.contentDigest
        ) return false
        if (src.backend === 'markdown') {
          const srcRelDigest = src.relPathDigest || digestHex(src.relPath || `facts/${validated.key}.md`)
          if (token.relPathDigest) return srcRelDigest === token.relPathDigest
          return (src.relPath || `facts/${validated.key}.md`) === `facts/${validated.key}.md`
        }
        return true
      })
      this.validateTokenAgainstState({
        token,
        canonicalProject: scope.project,
        key: validated.key,
        expectedRevision: validated.revision,
        meta,
        keyState,
        matchedSlot: matched,
        sameSlotConflict: probe.sameSlotConflict,
      })

      const isLegacyDelete = matched.isLegacy || matched.backend !== primaryStore.kind
      const opType = isLegacyDelete ? 'delete_legacy' : 'delete_primary'
      if (this.onDeletePhase) {
        await this.onDeletePhase('before-hide', { project: matched.project, key: validated.key, legacy: isLegacyDelete })
      }

      const opId = validated.operationId || `del_${randomUUID().replace(/-/g, '')}`
      const trashSlot = matched.backend === 'markdown' ? `${opId}-${validated.key}.md` : null
      const op = tx.insertPreparedOp({
        opId,
        key: validated.key,
        opType,
        requestDigest,
        sourceBackend: matched.backend,
        sourceSlotDigest: digestHex(matched.project),
        sourceIsLegacy: matched.isLegacy,
        sourceGeneration: token.generation,
        sourceRevision: matched.revision,
        sourceContentDigest: matched.contentDigest,
        sourceRowId: matched.rowId ?? null,
        sourceTokenDigest,
        sourceRelPath: matched.relPath ?? null,
        targetBackend: null,
        targetSlotDigest: null,
        targetGeneration: null,
        targetRevision: null,
        targetContentDigest: null,
        targetFtsDigest: null,
        targetRelPath: null,
        tempSlot: null,
        trashSlot,
        historySlot: null,
        maskTargets: null,
      })

      if (isLegacyDelete) {
        // Persist hidden status BEFORE removing physical legacy copy.
        tx.upsertMask({
          key: validated.key,
          sourceBackend: matched.backend,
          sourceSlotDigest: digestHex(matched.project),
          sourceContentDigest: matched.contentDigest,
          reason: 'delete_pending',
          opId,
        })
      }

      return {
        done: false,
        opId,
        op,
        resumed: false,
        sourceProject: matched.project,
        isLegacyDelete,
      }
    })

    if (tx1Result.done) return tx1Result.receipt

    if (this.onDeletePhase && !tx1Result.resumed) {
      await this.onDeletePhase('after-hide-before-remove', {
        opId: tx1Result.opId,
        project: tx1Result.sourceProject,
        key: validated.key,
        legacy: tx1Result.isLegacyDelete,
      })
      // Backward-compatible phase name used by existing SIGKILL recovery tests.
      await this.onDeletePhase('after-tombstone-before-forget', {
        opId: tx1Result.opId,
        project: tx1Result.sourceProject,
        key: validated.key,
        legacy: tx1Result.isLegacyDelete,
      })
    }

    // --- TX 2: Claim delete op under ledger BEGIN IMMEDIATE -> Conditional remove -> Finalize ---
    const opId = tx1Result.opId
    let deleteResult = null
    const tracker = { removalCompleted: false }

    try {
      deleteResult = await withLedgerWriteTransaction({
        ledgerPath: lp,
        projectDigest,
        primaryBackend,
        primaryStoreDigest,
        storePath: primaryStorePath,
        canonicalProject: scope.project,
        stateDir: this.effectiveStateDir(),
        busyTimeoutMs: this.lockTimeoutMs,
        requireExisting: true,
        signal: parsed.signal,
        queue: this.ledgerQueue,
      }, async tx => {
        const meta = tx.getMeta()
        const op = tx.getOperation(opId)
        if (!op) throw conflictError('Delete operation disappeared from ledger', 'OPERATION_NOT_FOUND')
        if (op.status === 'COMMITTED') {
          return this.receiptForCommittedOp(op, meta, scope, primaryStore)
        }
        if (op.status === 'OUTCOME_UNKNOWN') {
          throw unknownOutcomeError('Delete operation outcome is unknown; manual check required', opId)
        }

        const rec = await this.reconcileOpInTx(tx, op, scope, primaryStore, parsed.signal)
        if (rec.resolution === 'COMMITTED') return rec.receipt
        if (rec.resolution === 'OUTCOME_UNKNOWN') {
          return { _commitAndThrow: unknownOutcomeError('Delete target modified or evidence insufficient; operation stopped without touching new data', opId) }
        }
        return this.#executeDeleteBodyInTx(tx, op, rec, scope, parsed.signal, tracker)
      })
    } catch (error) {
      if (tracker.removalCompleted) {
        return {
          forgotten: validated.key,
          operation_id: opId,
          outcome: 'COMMITTED_PENDING',
          warning: `Removed from storage; ledger finalization pending reconciliation (${errorCode(error)})`,
        }
      }
      throw error
    }

    if (this.onDeletePhase) {
      await this.onDeletePhase('after-forget', {
        opId,
        project: tx1Result.sourceProject ?? scope.project,
        key: validated.key,
        legacy: Boolean(tx1Result.isLegacyDelete),
      })
    }

    return deleteResult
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
    await this.ledgerQueue.drain()
    const stores = Object.values(this.stores)
    this.stores = {}
    await Promise.allSettled(stores.map(store => store.close()))
  }
}

export const LocalEngine = MemoryService
