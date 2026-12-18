// Canonical Markdown store for the configured vault. Reads reconcile a derived catalog with a
// metadata scan of the project folder; there are no watchers, timers or queues. In read-only
// mode the catalog stays in memory and no directory, index, lock or note file is ever written.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, realpath, stat, lstat, unlink, readdir, link } from 'node:fs/promises'
import { resolve, relative, dirname, basename, join, sep, isAbsolute } from 'node:path'
import { terms } from '../core/text.js'
import { delay, withAbort, SerialQueue } from '../core/async.js'
import { redact } from '../core/secrets.js'
import { MemoryUnavailable } from '../core/errors.js'
import { MarkdownCatalog } from './catalog.js'
import { encodeNote, decodeNote, describeNote, isPrivate, revisionOf, scopeOf } from './note.js'
import { withFileLock, moveFile } from './file-lock.js'

const MAX_NOTE_BYTES = 100_000
const STABLE_MS = 100
const STABLE_LIMIT_MS = 1000
const READ_BATCH = 64
const SCAN_BATCH_BYTES = 512_000
const digest = value => createHash('sha256').update(value).digest('hex')
const within = (root, path) => { const p = relative(root, path); return p && p !== '..' && !p.startsWith(`..${sep}`) && !isAbsolute(p) }
// A note may still be mid-write only if it was modified in the last STABLE_MS. A modification time
// in the future (clock skew, restored or synced files) says nothing about an ongoing write.
const settling = mtimeMs => { const age = Date.now() - mtimeMs; return age >= 0 && age < STABLE_MS }
const signatureOf = info => [info.size, info.mtimeNs, info.ctimeNs, info.ino, info.dev].map(String).join(':')

/**
 * Create a brand-new Markdown file without ever exposing a half-written target path.
 * Writes the full payload to a same-directory `.tmp` file first, then publishes it with an
 * atomic exclusive hard link (`EEXIST` if the target already exists). On filesystems without
 * hard-link support (while already serialized by ledger/file lock), checks target absence and
 * publishes atomically via same-directory `rename` instead of ever writing directly to the
 * final target path.
 */
async function writeExclusiveAtomic(path, raw, onWritePhase = null, linkFn = link, { tempPath = null, unlinkFn = unlink } = {}) {
  const temp = tempPath || `${path}.${randomUUID()}.tmp`
  let published = false
  let cleanupWarning = null
  try {
    await writeFile(temp, raw, { flag: 'wx', mode: 0o600 })
    if (onWritePhase) await onWritePhase('before-publish', { path, temp })
    try {
      await linkFn(temp, path)
    } catch (error) {
      if (error.code === 'EEXIST') throw error
      if (error.code === 'EXDEV' || error.code === 'EPERM' || error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP') {
        const existing = await lstat(path).then(() => true, err => err.code === 'ENOENT' ? false : Promise.reject(err))
        if (existing) throw Object.assign(new Error('Target file already exists'), { code: 'EEXIST' })
        await rename(temp, path)
      } else {
        throw error
      }
    }
    published = true
    if (onWritePhase) await onWritePhase('after-publish', { path, temp })
  } finally {
    try {
      await unlinkFn(temp)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        if (published) cleanupWarning = `temp-cleanup-failed:${error?.code || error?.name || 'error'}`
        else throw error
      }
    }
  }
  return { published, temp, cleanupWarning }
}

function legacyMatchesTurn(raw, turn) {
  try {
    const { meta, body } = decodeNote(raw)
    if (meta.dsh_source_session && meta.dsh_source_session !== turn.sessionId) return false
    if (Number.isInteger(meta.dsh_end_seq)) return meta.dsh_end_seq === turn.endSeq
    const match = /end event:\s*(\d+)/.exec(body)
    if (match) return Number(match[1]) === turn.endSeq
    return true
  } catch {
    return true
  }
}

export class MarkdownStore {
  /**
   * root: vault directory (must already exist). stateDir: history, trash, locks and catalogs.
   * catalog: 'disk' (persistent derived index) or 'memory' (no derived files).
   * readOnly: forces in-memory catalog and forbids every filesystem write.
   */
  constructor({
    root,
    stateDir,
    scanner,
    catalog = 'disk',
    readOnly = false,
    onWritePhase = null,
    linkFile = link,
    renameFile = rename,
    unlinkFile = unlink,
  }) {
    if (!isAbsolute(root) || !isAbsolute(stateDir)) throw new Error('Knowledge paths must be absolute')
    this.kind = 'markdown'; this.root = root; this.stateDir = stateDir; this.scanner = scanner
    this.readOnly = Boolean(readOnly)
    this.onWritePhase = typeof onWritePhase === 'function' ? onWritePhase : null
    this.linkFile = typeof linkFile === 'function' ? linkFile : link
    this.renameFile = typeof renameFile === 'function' ? renameFile : rename
    this.unlinkFile = typeof unlinkFile === 'function' ? unlinkFile : unlink
    this.catalogMode = this.readOnly ? 'memory' : catalog
    this.projects = new Map(); this.writes = new SerialQueue(); this.closed = false
    this.lifetime = new AbortController()
    this.written = new Map()
  }

  async remember(path) {
    const signature = await lstat(path, { bigint: true }).then(signatureOf, () => null)
    if (signature) { this.written.set(path, signature); if (this.written.size > 256) this.written.delete(this.written.keys().next().value) }
  }

  folder(project) { return resolve(this.root, 'projects', scopeOf(project)) }

  defaultFactRelPath(key) { return `facts/${key}.md` }

  resolveFactRelPath(project, key, relPath = null) {
    const rawRel = typeof relPath === 'string' && relPath ? relPath.replace(/\\/g, '/') : this.defaultFactRelPath(key)
    const parts = rawRel.split('/').filter(Boolean)
    if (parts.length < 2 || parts[0] !== 'facts' || !parts.at(-1).endsWith('.md') || parts.some(p => p === '.' || p === '..')) {
      throw Object.assign(new Error('Invalid fact relative path'), { code: 'FOLDER_ESCAPED', outcome: 'NOT_APPLIED' })
    }
    const normalized = parts.join('/')
    const factsDir = resolve(this.folder(project), 'facts')
    const absPath = resolve(this.folder(project), ...parts)
    if (!within(factsDir, absPath)) {
      throw Object.assign(new Error('Knowledge path escaped project facts directory'), { code: 'FOLDER_ESCAPED', outcome: 'NOT_APPLIED' })
    }
    return { relPath: normalized, relPathDigest: digest(normalized), absPath }
  }

  notePath(project, key, relPath = null) {
    return this.resolveFactRelPath(project, key, relPath).absPath
  }

  trashPath(trashSlot) { return resolve(this.stateDir, 'trash', trashSlot) }

  historyPath(historySlot) { return resolve(this.stateDir, 'history', historySlot) }

  /** Zero-write existence probe: never creates directories, fails closed on non-ENOENT errors. */
  async hasProject(project) {
    const root = await this.vaultRoot()
    const folder = this.folder(project)
    let info
    try { info = await lstat(folder) }
    catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new MemoryUnavailable('Project knowledge folder is not a valid directory', 'FOLDER_INVALID')
    }
    if (!within(root, await realpath(folder))) {
      throw new MemoryUnavailable('Project knowledge folder escaped the vault', 'FOLDER_ESCAPED')
    }
    return true
  }

  async revisionOfKey(project, key) {
    const inspected = await this.inspectKey(project, key)
    if (inspected.state === 'absent') return 0
    if (inspected.state === 'present') return inspected.revision
    if (inspected.state === 'conflict') {
      throw Object.assign(new Error('Key has multiple conflicting Markdown notes'), { code: 'KEY_CONFLICT' })
    }
    throw Object.assign(new Error(`Knowledge slot is occupied or unreadable (${inspected.reason})`), { code: 'SLOT_OCCUPIED', reason: inspected.reason })
  }

  /**
   * Exact zero-write logical-key probe across `<project>/facts/`.
   * Uses the same logical-key rule as `describeNote` (`dsh_key` frontmatter with filename
   * fallback for valid keyless notes) and distinguishes:
   * - `absent`: zero matching files and default slot free
   * - `present`: exactly one verified physical file (may be renamed from `facts/<key>.md`)
   * - `conflict`: multiple physical files share the same logical key
   * - `occupied`: private, invalid, oversized, symlink, escaped, unstable, foreign, unreadable,
   *   or default filename occupied by a different logical key. Never exposes note content.
   */
  async inspectKey(project, key) {
    const root = await this.vaultRoot()
    const projectsDir = resolve(root, 'projects')
    try {
      const pInfo = await lstat(projectsDir)
      if (pInfo.isSymbolicLink() || !pInfo.isDirectory()) {
        return { state: 'occupied', reason: 'SYMLINK_FORBIDDEN', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'SYMLINK_FORBIDDEN' }] }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent', backend: 'markdown', project, key, candidates: [], occupied: [] }
      return { state: 'occupied', reason: 'UNREADABLE', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'UNREADABLE' }] }
    }

    const folder = resolve(projectsDir, scopeOf(project))
    try {
      const fInfo = await lstat(folder)
      if (fInfo.isSymbolicLink() || !fInfo.isDirectory()) {
        return { state: 'occupied', reason: 'SYMLINK_FORBIDDEN', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'SYMLINK_FORBIDDEN' }] }
      }
      if (!within(root, await realpath(folder))) {
        return { state: 'occupied', reason: 'FOLDER_ESCAPED', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'FOLDER_ESCAPED' }] }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent', backend: 'markdown', project, key, candidates: [], occupied: [] }
      return { state: 'occupied', reason: 'UNREADABLE', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'UNREADABLE' }] }
    }

    const factsDir = resolve(folder, 'facts')
    try {
      const dInfo = await lstat(factsDir)
      if (dInfo.isSymbolicLink() || !dInfo.isDirectory()) {
        return { state: 'occupied', reason: 'SYMLINK_FORBIDDEN', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'SYMLINK_FORBIDDEN' }] }
      }
      if (!within(root, await realpath(factsDir))) {
        return { state: 'occupied', reason: 'FOLDER_ESCAPED', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'FOLDER_ESCAPED' }] }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent', backend: 'markdown', project, key, candidates: [], occupied: [] }
      return { state: 'occupied', reason: 'UNREADABLE', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'UNREADABLE' }] }
    }

    const defaultRel = this.defaultFactRelPath(key)
    const defaultPath = resolve(factsDir, `${key}.md`)
    if (!within(factsDir, defaultPath)) {
      return { state: 'occupied', reason: 'FOLDER_ESCAPED', backend: 'markdown', project, key, candidates: [], occupied: [{ reason: 'FOLDER_ESCAPED' }] }
    }

    const candidates = []
    const occupied = []
    const visitedPaths = new Set()

    const inspectOneFile = async (fullPath, relPath) => {
      visitedPaths.add(fullPath)
      const isDefaultSlot = relPath === defaultRel
      const fallbackKey = basename(relPath, '.md')
      const isNameMatch = isDefaultSlot || fallbackKey === key
      const relPathDigest = digest(relPath)
      const recordOccupied = reason => {
        occupied.push({ reason, relPath, relPathDigest })
      }

      let before
      try { before = await lstat(fullPath, { bigint: true }) }
      catch (error) {
        if (error?.code === 'ENOENT') return
        if (isNameMatch) recordOccupied('UNREADABLE')
        return
      }
      if (before.isSymbolicLink() || !before.isFile()) {
        if (isNameMatch) recordOccupied('SYMLINK_FORBIDDEN')
        return
      }
      if (before.size > BigInt(MAX_NOTE_BYTES)) {
        if (isNameMatch) recordOccupied('NOTE_OVERSIZED')
        return
      }
      let rawBuf
      try { rawBuf = await readFile(fullPath) }
      catch (error) {
        if (error?.code === 'ENOENT') {
          if (isNameMatch) recordOccupied('UNSTABLE_NOTE')
          return
        }
        if (isNameMatch) recordOccupied('UNREADABLE')
        return
      }
      const after = await lstat(fullPath, { bigint: true }).catch(() => null)
      if (!after || signatureOf(after) !== signatureOf(before)) {
        if (isNameMatch) recordOccupied('UNSTABLE_NOTE')
        return
      }
      if (rawBuf.length > MAX_NOTE_BYTES) {
        if (isNameMatch) recordOccupied('NOTE_OVERSIZED')
        return
      }
      const raw = rawBuf.toString('utf8')
      const contentDigest = digest(rawBuf)
      let decoded
      try { decoded = decodeNote(raw) }
      catch {
        if (isNameMatch) recordOccupied('NOTE_INVALID')
        return
      }

      const explicitKey = typeof decoded.meta.dsh_key === 'string' && decoded.meta.dsh_key ? decoded.meta.dsh_key : ''
      const logicalKey = explicitKey || fallbackKey

      // If facts/<key>.md holds a note whose frontmatter declares a DIFFERENT dsh_key,
      // the default path is occupied so creating `key` cannot clobber the other note.
      if (isDefaultSlot && explicitKey && explicitKey !== key) {
        recordOccupied('SLOT_NAME_COLLISION')
        return
      }
      if (logicalKey !== key) return

      if (isPrivate(decoded.meta)) {
        recordOccupied('PRIVATE_NOTE')
        return
      }
      if (decoded.meta.dsh_project !== project) {
        if (isNameMatch) recordOccupied('FOREIGN_PROJECT')
        return
      }
      const updated = Number(decoded.meta.dsh_updated_at)
      candidates.push({
        state: 'present',
        backend: 'markdown',
        project,
        key,
        relPath,
        relPathDigest,
        candidateId: `cand_${relPathDigest.slice(0, 12)}`,
        isDefaultPath: isDefaultSlot,
        revision: revisionOf(raw),
        contentDigest,
        path: fullPath,
        rawByteLength: rawBuf.length,
        updatedAt: Number.isFinite(updated) ? updated : Math.round(Number(before.mtimeNs / 1_000_000n)),
      })
    }

    // Walk ONLY `<project>/facts/` (never outside the project's facts directory).
    const walkFacts = async dir => {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) }
      catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
        occupied.push({ reason: 'UNREADABLE' })
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const full = join(dir, entry.name)
        const rel = relative(folder, full).split(sep).join('/')
        if (entry.isSymbolicLink()) {
          if (rel === defaultRel || (entry.name.endsWith('.md') && basename(entry.name, '.md') === key)) {
            occupied.push({ reason: 'SYMLINK_FORBIDDEN', relPath: rel, relPathDigest: digest(rel) })
          }
          continue
        }
        if (entry.isDirectory()) {
          if (rel === defaultRel) {
            occupied.push({ reason: 'SYMLINK_FORBIDDEN', relPath: rel, relPathDigest: digest(rel) })
            continue
          }
          await walkFacts(full)
        } else if (entry.name.endsWith('.md')) {
          await inspectOneFile(full, rel)
        }
      }
    }
    await walkFacts(factsDir)

    // Ensure direct defaultPath is checked if it existed as a non-directory special entry skipped above.
    if (!visitedPaths.has(defaultPath)) {
      const defInfo = await lstat(defaultPath).catch(err => err?.code === 'ENOENT' ? null : { _err: err })
      if (defInfo) {
        if (defInfo._err) occupied.push({ reason: 'UNREADABLE', relPath: defaultRel, relPathDigest: digest(defaultRel) })
        else if (defInfo.isSymbolicLink() || !defInfo.isFile()) occupied.push({ reason: 'SYMLINK_FORBIDDEN', relPath: defaultRel, relPathDigest: digest(defaultRel) })
      }
    }

    candidates.sort((a, b) => a.relPath.localeCompare(b.relPath))
    if (occupied.length > 0) {
      return { state: 'occupied', reason: occupied[0].reason, backend: 'markdown', project, key, occupied, candidates }
    }
    if (candidates.length === 0) {
      return { state: 'absent', backend: 'markdown', project, key, candidates: [], occupied: [] }
    }
    if (candidates.length === 1) {
      return { state: 'present', unique: true, ...candidates[0], candidates, occupied: [] }
    }
    return { state: 'conflict', backend: 'markdown', project, key, candidates, occupied: [] }
  }

  /** Inspect raw bytes at one physical fact relative path for crash recovery (even if non-standard note). */
  async inspectRawSlot(project, key, relPath = null) {
    const root = await this.vaultRoot()
    const resolved = this.resolveFactRelPath(project, key, relPath)
    const path = resolve(root, 'projects', scopeOf(project), ...resolved.relPath.split('/'))
    try {
      const info = await lstat(path, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return { state: 'occupied', reason: 'SYMLINK_FORBIDDEN', path, relPath: resolved.relPath, relPathDigest: resolved.relPathDigest }
      const buf = await readFile(path)
      return { state: 'present', path, relPath: resolved.relPath, relPathDigest: resolved.relPathDigest, contentDigest: digest(buf), revision: revisionOf(buf.toString('utf8')), bytes: buf.length }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent', path, relPath: resolved.relPath, relPathDigest: resolved.relPathDigest }
      return { state: 'occupied', reason: error?.code || 'UNREADABLE', path, relPath: resolved.relPath, relPathDigest: resolved.relPathDigest }
    }
  }

  /** Inspect deterministic trash slot for delete crash recovery. */
  async inspectTrashSlot(trashSlot) {
    if (!trashSlot) return { state: 'absent' }
    const path = this.trashPath(trashSlot)
    try {
      const info = await lstat(path, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return { state: 'occupied', reason: 'SYMLINK_FORBIDDEN', path }
      const buf = await readFile(path)
      return { state: 'present', path, contentDigest: digest(buf), bytes: buf.length }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent', path }
      return { state: 'occupied', reason: error?.code || 'UNREADABLE', path }
    }
  }

  /** Remove a verified source file after cross-volume trash copy is confirmed complete. */
  async removeVerifiedSource(project, key, expectedContentDigest, relPath = null) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const root = await this.vaultRoot()
    const resolved = this.resolveFactRelPath(project, key, relPath)
    const path = resolve(root, 'projects', scopeOf(project), ...resolved.relPath.split('/'))
    const info = await lstat(path).catch(error => { if (error?.code === 'ENOENT') return null; throw error })
    if (!info) return { removed: false, alreadyAbsent: true }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw Object.assign(new Error('Source file is not a regular file'), { code: 'OUTCOME_UNKNOWN', outcome: 'OUTCOME_UNKNOWN' })
    }
    const buf = await readFile(path)
    if (digest(buf) !== expectedContentDigest) {
      throw Object.assign(new Error('Source file changed before removal; preserved'), { code: 'OUTCOME_UNKNOWN', outcome: 'OUTCOME_UNKNOWN' })
    }
    await this.unlinkFile(path)
    return { removed: true, alreadyAbsent: false }
  }

  /** Move one verified non-selected duplicate file out of active scope into recoverable trash. */
  async archiveDuplicateToTrash(project, key, relPath, expectedContentDigest, trashSlot, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const root = await this.vaultRoot()
    const resolved = this.resolveFactRelPath(project, key, relPath)
    const path = resolve(root, 'projects', scopeOf(project), ...resolved.relPath.split('/'))
    const rawBuf = await this.readExistingBuffer(path)
    if (rawBuf === null) {
      const trash = await this.inspectTrashSlot(trashSlot)
      if (trash.state === 'present' && trash.contentDigest === expectedContentDigest) {
        return { moved: false, alreadyArchived: true, recoverable_at: trash.path, trash_slot: trashSlot }
      }
      throw Object.assign(new Error('Duplicate source changed before disambiguation; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    }
    if (digest(rawBuf) !== expectedContentDigest) {
      throw Object.assign(new Error('Duplicate source content changed before disambiguation; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    }
    const backup = this.trashPath(trashSlot)
    await mkdir(dirname(backup), { recursive: true, mode: 0o700 })
    const stagingPath = `${backup}.tmp`
    await moveFile(path, backup, {
      renameFile: options.renameFile ?? this.renameFile,
      linkFile: options.linkFile ?? this.linkFile,
      expectedDigest: expectedContentDigest,
      stagingPath,
      onPhase: options.onDeletePhase ?? null,
    })
    return { moved: true, alreadyArchived: false, recoverable_at: backup, trash_slot: trashSlot }
  }

  /** Best-effort cleanup of a leftover temp file in facts/ (or nested facts/ subdir). */
  async cleanupTempFile(project, tempSlot, relPath = null) {
    if (!tempSlot || this.readOnly) return { cleaned: false }
    try {
      const root = await this.vaultRoot()
      const baseDir = relPath
        ? dirname(resolve(root, 'projects', scopeOf(project), ...relPath.split('/')))
        : resolve(root, 'projects', scopeOf(project), 'facts')
      const tempPath = resolve(baseDir, tempSlot)
      if (!within(root, tempPath)) return { cleaned: false }
      await this.unlinkFile(tempPath)
      return { cleaned: true }
    } catch (error) {
      if (error?.code === 'ENOENT') return { cleaned: true }
      return { cleaned: false, warning: `temp-cleanup-failed:${error?.code || error?.name || 'error'}` }
    }
  }

  async cleanupTrashTemp(trashSlot) {
    if (!trashSlot || this.readOnly) return
    const staging = `${this.trashPath(trashSlot)}.tmp`
    await this.unlinkFile(staging).catch(() => {})
  }

  /** All currently indexed note keys in `project` after reconciliation (zero writes in readOnly mode). */
  async keysOf(project, { signal } = {}) {
    const state = await this.sync(project, signal)
    return new Set(state.catalog.keys())
  }

  async vaultRoot() {
    try {
      const real = await realpath(this.root)
      if (!(await stat(real)).isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
      return real
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new MemoryUnavailable('Knowledge root is missing; restore it or update knowledgeRoot', 'VAULT_MISSING')
      throw new MemoryUnavailable(`Knowledge root is unreadable (${error.code ?? 'unknown'})`, 'VAULT_UNREADABLE')
    }
  }

  /** Per-project state: catalog plus the single in-flight reconciliation. Opened once per project. */
  async project(project, signal) {
    let state = this.projects.get(project)
    if (!state) {
      state = { clock: 0, running: null, catalog: null, degraded: null, last: null, opening: null }
      this.projects.set(project, state)
    }
    state.opening ??= this.openCatalog(project, state)
    state.opening.catch(() => { if (!state.catalog) state.opening = null })
    await withAbort(state.opening, signal)
    return state
  }

  async openCatalog(project, state) {
    const identity = { root: this.root, project, policy: await this.scanner.policy(this.lifetime.signal) }
    if (this.closed) throw new Error('Knowledge store closed')
    let catalog = null
    if (!this.readOnly && this.catalogMode === 'disk') {
      const path = resolve(this.stateDir, 'recall-index', `${digest(`${this.root}\n${project}`).slice(0, 32)}.sqlite`)
      try { catalog = new MarkdownCatalog(path, identity); state.degraded = null }
      catch (error) { state.degraded = `catalog-unavailable:${error.code ?? error.name}` }
    }
    state.catalog = catalog ?? new MarkdownCatalog(':memory:', identity)
    state.catalogPath = state.catalog.path
  }

  /** Reconcile once for every caller that arrived before the reconciliation started. */
  async sync(project, signal) {
    const state = await this.project(project, signal)
    const requested = ++state.clock
    while (true) {
      if (state.running && state.running.started >= requested) return withAbort(state.running.promise, signal)
      if (state.running) { await withAbort(state.running.promise.catch(() => {}), signal); continue }
      const started = ++state.clock
      const promise = this.reconcile(project, state, this.lifetime.signal)
      state.running = { started, promise }
      promise.then(() => {}, () => {}).finally(() => { if (state.running?.promise === promise) state.running = null })
      return withAbort(promise, signal)
    }
  }

  async scan(folder, root) {
    const files = []
    const walk = async dir => {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) }
      catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return; throw error }
      const infos = await Promise.all(entries.map(async entry => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return { path, directory: true }
        if (!entry.isFile() || !entry.name.endsWith('.md')) return null
        try { return { path, info: await lstat(path, { bigint: true }) } }
        catch (error) { if (error.code === 'ENOENT') return null; throw error }
      }))
      for (const item of infos) {
        if (!item) continue
        if (item.directory) await walk(item.path)
        else if (item.info.isFile()) files.push({ path: item.path, signature: signatureOf(item.info), size: Number(item.info.size), mtimeMs: Number(item.info.mtimeNs / 1_000_000n) })
      }
    }
    const info = await lstat(folder).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!info) return files
    if (!info.isDirectory()) throw new MemoryUnavailable('Project knowledge folder is not a directory', 'FOLDER_INVALID')
    if (!within(root, await realpath(folder))) throw new MemoryUnavailable('Project knowledge folder escaped the vault', 'FOLDER_ESCAPED')
    await walk(folder)
    return files
  }

  async stable(file) {
    if (this.written.get(file.path) === file.signature) return file
    const started = Date.now()
    let current = file
    while (settling(current.mtimeMs)) {
      if (Date.now() - started > STABLE_LIMIT_MS) return null
      await delay(STABLE_MS)
      try {
        const info = await lstat(file.path, { bigint: true })
        const next = { ...file, signature: signatureOf(info), size: Number(info.size), mtimeMs: Number(info.mtimeNs / 1_000_000n) }
        if (!info.isFile()) return null
        if (next.signature === current.signature && !settling(next.mtimeMs)) return next
        current = next
      } catch { return null }
    }
    return current
  }

  async reconcile(project, state, signal) {
    const root = await this.vaultRoot()
    const folder = this.folder(project)
    const listing = await this.scan(folder, root)
    const known = state.catalog.signatures()
    const current = new Set(listing.map(file => file.path))
    const removed = [...known.keys()].filter(path => !current.has(path))
    const changed = listing.filter(file => known.get(file.path) !== file.signature)
    const diagnostics = { notes: listing.length, read: 0, removed: removed.length, unstable: 0, invalid: 0, oversized: 0 }
    const rows = []
    for (let start = 0; start < changed.length; start += READ_BATCH) {
      signal?.throwIfAborted()
      const batch = []
      for (const candidate of changed.slice(start, start + READ_BATCH)) {
        if (candidate.size > MAX_NOTE_BYTES) { diagnostics.oversized++; rows.push({ path: candidate.path, signature: candidate.signature, state: 'invalid' }); continue }
        const file = await this.stable(candidate)
        if (!file) { diagnostics.unstable++; removed.push(candidate.path); continue }
        batch.push(file)
      }
      const notes = await this.readMany(batch.map(file => file.path), signal)
      diagnostics.read += batch.length
      for (let i = 0; i < batch.length; i++) {
        const file = batch[i], note = notes[i]
        const after = await lstat(file.path, { bigint: true }).then(signatureOf, () => null)
        if (!note || after !== file.signature || note.signature !== file.signature) { diagnostics.unstable++; removed.push(file.path); continue }
        rows.push(this.row(project, folder, file, note, diagnostics))
      }
    }
    state.catalog.apply(rows, removed)
    state.last = { ...diagnostics, at: new Date().toISOString() }
    return state
  }

  row(project, folder, file, note, diagnostics) {
    if (note.error) { diagnostics.invalid++; return { path: file.path, signature: file.signature, state: 'invalid' } }
    if (isPrivate(note.meta)) return { path: file.path, signature: file.signature, state: 'private' }
    const described = describeNote(note, { project, relativePath: relative(folder, file.path), mtimeMs: file.mtimeMs })
    if (!described) return { path: file.path, signature: file.signature, state: 'foreign' }
    return { path: file.path, signature: file.signature, state: 'indexed', note: described }
  }

  /**
   * Read notes with their signatures and screen them for credentials in batches.
   * Returns { raw, meta, body, signature, revision, contentDigest } | { error } | null per path.
   */
  async readMany(paths, signal) {
    const raws = await Promise.all(paths.map(async path => {
      try {
        const before = await lstat(path, { bigint: true })
        if (!before.isFile() || before.size > BigInt(MAX_NOTE_BYTES)) return null
        const buf = await readFile(path)
        return { raw: buf.toString('utf8'), contentDigest: digest(buf), signature: signatureOf(before) }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EISDIR') return null
        if (error.code === 'EACCES' || error.code === 'EPERM') {
          const sig = await lstat(path, { bigint: true }).then(signatureOf, () => '')
          return { error: 'NOTE_UNREADABLE', signature: sig }
        }
        throw error
      }
    }))
    const cleaned = new Array(raws.length).fill(null)
    for (let start = 0; start < raws.length;) {
      let end = start, size = 0
      while (end < raws.length && size < SCAN_BATCH_BYTES) size += Buffer.byteLength(raws[end++]?.raw ?? '') + 100
      const batch = raws.slice(start, end).map(item => item?.raw ?? '')
      const separator = `\nDSH_BOUNDARY_${digest(batch.join('\n'))}\n`
      let values = (await this.scanner.sanitize(batch.join(separator), signal)).split(separator)
      if (values.length !== batch.length) {
        values = []
        for (const raw of batch) values.push(await this.scanner.sanitize(raw, signal))
      }
      values.forEach((value, i) => { cleaned[start + i] = value; if (raws[start + i]?.raw) this.scanner.remember(raws[start + i].raw, value) })
      start = end
    }
    return raws.map((item, i) => {
      if (!item) return null
      if (item.error) return item
      try { return { ...decodeNote(cleaned[i]), signature: item.signature, revision: revisionOf(item.raw), contentDigest: item.contentDigest } }
      catch (error) { if (error.code === 'NOTE_INVALID') return { error: error.code, signature: item.signature }; throw error }
    })
  }

  async candidates(project, prepared, { signal } = {}) {
    const state = await this.sync(project, signal)
    return { ...state.catalog.candidates(prepared), diagnostics: this.diagnostics(state) }
  }

  async recent(project, limit, { signal } = {}) {
    const state = await this.sync(project, signal)
    return { docs: state.catalog.recent(limit), diagnostics: this.diagnostics(state) }
  }

  diagnostics(state) {
    const last = state.last ?? {}
    return { degraded: state.degraded ?? (last.unstable ? 'unstable-notes' : null), unstable: last.unstable ?? 0, invalid: last.invalid ?? 0 }
  }

  /** Reread one catalogued note; the returned record never comes from cached content. */
  async load(project, doc, { signal } = {}) {
    const folder = this.folder(project)
    if (!within(folder, doc.path)) return null
    try {
      const actual = await realpath(doc.path)
      if (!within(await realpath(this.root), actual)) return null
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    const [note] = await this.readMany([doc.path], signal)
    if (!note || note.error || isPrivate(note.meta)) return null
    const after = await lstat(doc.path, { bigint: true }).then(signatureOf, () => null)
    if (doc.signature && (note.signature !== doc.signature || after !== doc.signature)) return null
    const info = await lstat(doc.path).catch(() => null)
    const described = describeNote(note, { project, relativePath: relative(folder, doc.path), mtimeMs: info?.mtimeMs ?? 0 })
    if (!described) return null
    const { parts } = described
    const summary = described.kind === 'task-record' || !parts.conclusion ? (parts.rest || parts.searchable) : parts.conclusion
    const relPath = relative(folder, doc.path).split(sep).join('/')
    return {
      doc: { ...doc, key: described.key, title: described.title, kind: described.kind, status: described.status, updatedAt: described.updatedAt,
        titleTerms: new Set(described.titleTerms), bodyTerms: new Set(described.bodyTerms) },
      record: { key: described.key, revision: note.revision, title: redact(described.title).slice(0, 160), kind: described.kind, status: described.status,
        summary: redact(summary).slice(0, 2200), evidence: redact(parts.evidence || `Markdown note: ${relative(this.root, doc.path)}`).slice(0, 1000),
        source_session: described.sourceSession, updated_at: described.updatedAt, files: described.files, path: doc.path },
      meta: {
        contentDigest: note.contentDigest,
        relPath,
        relPathDigest: digest(relPath),
      },
    }
  }

  lockFile(path) { return resolve(this.stateDir, 'locks', `${digest(path).slice(0, 32)}.lock`) }

  async directory(path, create) {
    if (create && this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const root = await this.vaultRoot()
    const target = resolve(root, relative(this.root, path))
    if (!within(root, target)) throw new Error('Knowledge path escaped the vault')
    let cursor = root
    for (const part of relative(root, target).split(sep)) {
      cursor = resolve(cursor, part)
      if (create) { try { await mkdir(cursor, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e } }
      const info = await lstat(cursor)
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Knowledge directories cannot be symbolic links')
    }
    return target
  }

  async readExisting(path) {
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('Knowledge files cannot be symbolic links')
      return await readFile(path, 'utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  async readExistingBuffer(path) {
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('Knowledge files cannot be symbolic links')
      return await readFile(path)
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  /** Writers of one note are serialized in-process and across processes; Markdown stays canonical. */
  exclusive(path, operation, signal) {
    if (this.readOnly) return Promise.reject(new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY'))
    return this.writes.run(path, async () => {
      await mkdir(resolve(this.stateDir, 'locks'), { recursive: true, mode: 0o700 })
      return withFileLock(this.lockFile(path), operation, { signal })
    })
  }

  /** Build and scanner-screen the exact post-publish Markdown payload before ledger PREPARE. */
  async prepareSave(project, input, files, sourceSession, updatedAt = Date.now(), signal = null) {
    const { key, title, kind, summary, evidence } = input
    const raw = await this.scanner.sanitize(encodeNote({
      title, type: 'note', tags: ['dsh', 'verified'], dsh_project: project,
      dsh_key: key, dsh_kind: kind, dsh_status: 'verified', dsh_updated_at: updatedAt,
      dsh_files: files, dsh_source_session: sourceSession,
    }, `# ${title}\n\n## Conclusion\n${summary}\n\n## Evidence\n${evidence}\n\n## Search terms\n${terms(`${title} ${summary} ${evidence}`).join(' ')}`), signal)
    const rawBuffer = Buffer.from(raw, 'utf8')
    return {
      key,
      raw,
      rawBuffer,
      contentDigest: digest(rawBuffer),
      revision: revisionOf(raw),
      updatedAt,
      files,
    }
  }

  async #publishCore(project, prepared, {
    expected = 0,
    expectAbsent = false,
    expectedContentDigest = null,
    targetRelPath = null,
    tempSlot = null,
    historySlot = null,
    onWritePhase = null,
    signal = null,
  } = {}) {
    const resolvedTarget = this.resolveFactRelPath(project, prepared.key, targetRelPath)
    const dir = await this.directory(dirname(resolvedTarget.absPath), true)
    const path = resolve(dir, basename(resolvedTarget.absPath))
    const phaseHook = typeof onWritePhase === 'function' ? onWritePhase : this.onWritePhase
    signal?.throwIfAborted()

    const oldBuf = await this.readExistingBuffer(path)
    const oldStr = oldBuf ? oldBuf.toString('utf8') : null
    const oldRev = oldStr ? revisionOf(oldStr) : 0
    const oldDigest = oldBuf ? digest(oldBuf) : null
    if (expectAbsent) {
      if (oldBuf !== null) {
        throw Object.assign(new Error(`Memory changed; search again before replacing it (current ${oldRev})`), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
    } else {
      if (oldRev !== expected) {
        throw Object.assign(new Error(`Memory changed; search again before replacing it (current ${oldRev})`), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
      if (expectedContentDigest && oldDigest !== expectedContentDigest) {
        throw Object.assign(new Error('Note was edited before saving; search again and retry'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      }
    }

    const tempPath = tempSlot ? resolve(dir, tempSlot) : `${path}.${randomUUID()}.tmp`
    if (tempSlot) {
      await this.unlinkFile(tempPath).catch(err => { if (err?.code !== 'ENOENT') throw err })
    }

    let cleanupWarning = null
    if (!oldBuf) {
      try {
        const res = await writeExclusiveAtomic(path, prepared.raw, phaseHook, this.linkFile, { tempPath, unlinkFn: this.unlinkFile })
        cleanupWarning = res.cleanupWarning
      } catch (error) {
        if (error.code === 'EEXIST') throw Object.assign(new Error('Memory changed; search again before replacing it'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
        throw error
      }
    } else {
      const history = historySlot
        ? this.historyPath(historySlot)
        : resolve(this.stateDir, 'history', `${Date.now()}-${randomUUID()}.md`)
      await mkdir(dirname(history), { recursive: true, mode: 0o700 })
      try {
        await writeFile(history, oldBuf, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        const existingHist = await readFile(history).catch(() => null)
        if (!existingHist || digest(existingHist) !== oldDigest) throw error
      }
      let published = false
      try {
        await writeFile(tempPath, prepared.raw, { flag: 'wx', mode: 0o600 })
        if (phaseHook) await phaseHook('before-publish', { path, temp: tempPath, history })
        const recheckBuf = await readFile(path)
        if (digest(recheckBuf) !== oldDigest) {
          throw Object.assign(new Error('Note was edited while saving; search again and retry'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
        }
        await this.renameFile(tempPath, path)
        published = true
        if (phaseHook) await phaseHook('after-publish', { path, temp: tempPath, history })
      } finally {
        try {
          await this.unlinkFile(tempPath)
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            if (published) cleanupWarning = `temp-cleanup-failed:${error?.code || error?.name || 'error'}`
            else throw error
          }
        }
      }
    }

    try { await this.remember(path) }
    catch (error) { cleanupWarning ??= `remember-failed:${error?.code || error?.name || 'error'}` }

    return {
      key: prepared.key,
      revision: prepared.revision,
      files: prepared.files,
      path,
      rel_path: resolvedTarget.relPath,
      rel_path_digest: resolvedTarget.relPathDigest,
      updated_at: prepared.updatedAt,
      content_digest: prepared.contentDigest,
      ...(cleanupWarning ? { cleanup_warning: cleanupWarning } : {}),
    }
  }

  async publishPreparedSave(project, prepared, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    if (options.coordinatedByLedger) {
      return this.#publishCore(project, prepared, options)
    }
    const resolvedTarget = this.resolveFactRelPath(project, prepared.key, options.targetRelPath ?? null)
    const dir = await this.directory(dirname(resolvedTarget.absPath), true)
    const path = resolve(dir, basename(resolvedTarget.absPath))
    return this.exclusive(path, () => this.#publishCore(project, prepared, options), options.signal)
  }

  async save(project, input, files, sourceSession, signal, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const updatedAt = Number.isSafeInteger(options.updatedAt) ? options.updatedAt : Date.now()
    const prepared = await this.prepareSave(project, input, files, sourceSession, updatedAt, signal)
    return this.publishPreparedSave(project, prepared, { ...options, expected: input.expected, signal })
  }

  async #forgetCore(project, key, revision, {
    expectedContentDigest = null,
    sourceRelPath = null,
    trashSlot = null,
    renameFile = null,
    linkFile = null,
    onDeletePhase = null,
  } = {}) {
    const resolvedSource = this.resolveFactRelPath(project, key, sourceRelPath)
    const path = resolvedSource.absPath
    await this.directory(dirname(path), false).catch(error => {
      if (error.code === 'ENOENT') throw Object.assign(new Error('Memory missing; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      throw error
    })
    const rawBuf = await this.readExistingBuffer(path)
    if (rawBuf === null) throw Object.assign(new Error('Memory missing; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    const raw = rawBuf.toString('utf8')
    const currentDigest = digest(rawBuf)
    if (revisionOf(raw) !== revision) {
      throw Object.assign(new Error('Memory changed; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    }
    if (expectedContentDigest && currentDigest !== expectedContentDigest) {
      throw Object.assign(new Error('Memory content changed; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    }
    const backup = trashSlot
      ? this.trashPath(trashSlot)
      : resolve(this.stateDir, 'trash', `${Date.now()}-${randomUUID()}-${key}.md`)
    await mkdir(dirname(backup), { recursive: true, mode: 0o700 })
    const stagingPath = trashSlot ? `${backup}.tmp` : null
    await moveFile(path, backup, {
      renameFile: renameFile ?? this.renameFile,
      linkFile: linkFile ?? this.linkFile,
      expectedDigest: expectedContentDigest ?? currentDigest,
      stagingPath,
      onPhase: onDeletePhase,
    })
    return { forgotten: key, recoverable_at: backup, trash_slot: trashSlot ?? null, rel_path: resolvedSource.relPath }
  }

  async forget(project, key, revision, signal, options = {}) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    if (options.coordinatedByLedger) {
      return this.#forgetCore(project, key, revision, options)
    }
    const resolvedSource = this.resolveFactRelPath(project, key, options.sourceRelPath ?? null)
    const path = resolvedSource.absPath
    await this.directory(dirname(path), false).catch(error => {
      if (error.code === 'ENOENT') throw Object.assign(new Error('Memory missing; search again'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
      throw error
    })
    return this.exclusive(path, () => this.#forgetCore(project, key, revision, options), signal)
  }

  /**
   * Write one unverified task journal keyed by (sessionId, turn, endSeq).
   * Deduplicates against both the new `<hash>-<turn>-<endSeq>.md` path and legacy 0.5.x/0.6.x
   * `<hash>-<turn>.md` files so upgrades and replays never write duplicate journals.
   */
  async writeJournal(project, turn, signal) {
    if (this.readOnly) throw new MemoryUnavailable('Project memory store is read-only', 'READ_ONLY')
    const dir = await this.directory(resolve(this.folder(project), 'journal'), true)
    const prefix = digest(turn.sessionId).slice(0, 16)
    const endSeq = Number.isInteger(turn.endSeq) ? turn.endSeq : 0
    const path = resolve(dir, `${prefix}-${turn.turn}-${endSeq}.md`)
    const legacyPath = resolve(dir, `${prefix}-${turn.turn}.md`)
    const lockTarget = resolve(dir, `${prefix}-${turn.turn}`)
    return this.exclusive(lockTarget, async () => {
      signal?.throwIfAborted()
      if (await this.readExisting(path) !== null) return { path, created: false, duplicate: 'end-seq' }
      const legacyRaw = await this.readExisting(legacyPath)
      if (legacyRaw !== null && legacyMatchesTurn(legacyRaw, { ...turn, endSeq })) {
        return { path: legacyPath, created: false, duplicate: 'legacy-turn' }
      }
      const existingNames = await readdir(dir).catch(() => [])
      const endSeqPattern = new RegExp(`^${prefix}-[^-]+-${endSeq}\\.md$`)
      const matched = existingNames.find(name => endSeqPattern.test(name))
      if (matched) return { path: resolve(dir, matched), created: false, duplicate: 'end-seq' }

      let { prompt, reply } = await this.scanner.sanitizeObject({ prompt: turn.prompt, reply: turn.reply }, signal)
      prompt = prompt.slice(0, 1000); reply = reply.slice(0, 6000)
      const title = redact(prompt.trim().split('\n')[0]).slice(0, 100) || 'Task record'
      const tools = turn.tools
      const body = redact(`# ${title}\n\nTask status: ${turn.status}. This task record has not been independently verified and must not be treated as verified evidence.\n\n## Request\n${prompt}\n\n## Final reply\n${reply || 'No final text reply.'}\n\n## Execution evidence\nTool calls: ${tools.length}; tools: ${[...new Set(tools)].join(', ') || 'none'}. Source session: ${turn.sessionId}; turn: ${turn.turn}; end event: ${endSeq}.`)
      const meta = {
        title, type: 'note', tags: ['dsh', 'task-record', turn.status],
        dsh_project: project, dsh_status: turn.status, dsh_updated_at: turn.time,
        dsh_source_session: turn.sessionId, dsh_turn: turn.turn, dsh_end_seq: endSeq,
        ...(turn.checkoutDir ? { dsh_checkout: turn.checkoutDir } : {}),
        ...(turn.host ? { dsh_host: turn.host } : {}),
      }
      const raw = await this.scanner.sanitize(encodeNote(meta, `${body}\n\n## Search terms\n${terms(body).slice(0, 600).join(' ')}`), signal)
      try { await writeExclusiveAtomic(path, raw, this.onWritePhase, this.linkFile, { unlinkFn: this.unlinkFile }); await this.remember(path); return { path, created: true } }
      catch (error) { if (error.code === 'EEXIST') return { path, created: false, duplicate: 'end-seq' }; throw error }
    }, signal)
  }

  status(project) {
    const state = this.projects.get(project)
    return { backend: 'markdown', vault: this.root, folder: this.folder(project), read_only: this.readOnly,
      catalog: this.readOnly ? null : (state?.catalogPath ?? null),
      catalog_mode: this.readOnly || state?.catalog?.path === ':memory:' ? 'memory' : 'disk',
      catalog_rebuilt: state?.catalog?.rebuilt ?? null,
      catalog_counts: state?.catalog?.counts() ?? null, last_reconcile: state?.last ?? null, degraded: state?.degraded ?? null }
  }

  async close() {
    this.closed = true
    this.lifetime.abort(new Error('Knowledge store closed'))
    await this.writes.drain()
    for (const state of this.projects.values()) {
      await state.opening?.catch(() => {})
      await state.running?.promise.catch(() => {})
      state.catalog?.close()
    }
    this.projects.clear()
  }
}
