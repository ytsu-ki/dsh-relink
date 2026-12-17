// The canonical record contract shared by both stores: input validation, evidence
// fingerprints and freshness. Evidence files are always fingerprinted against the active
// checkout directory (`checkoutDir`), never a different worktree's main directory.
import { createHash } from 'node:crypto'
import { realpath, stat, readFile } from 'node:fs/promises'
import { resolve, relative } from 'node:path'
import { text, keyOf } from './text.js'
import { inside } from './scope.js'

export const KINDS = Object.freeze(['fact', 'workflow', 'pitfall'])
export const LIMITS = Object.freeze({ title: 160, summary: 2000, evidence: 1000, files: 6, path: 500, evidenceBytes: 1_048_576 })
const DAY = 86_400_000

const credentialPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{16,}|\b(?:api[_-]?key|authorization|password|access[_-]?token)\s*[:=]\s*(?:bearer\s+)?\S{8,}/i

export function assertNoObviousSecret(value) {
  if (credentialPattern.test(value)) throw new Error('Memory appears to contain a credential; remove it before saving')
}

const OP_ID_RE = /^[A-Za-z0-9._-]{8,128}$/
const CONFLICT_RESOLUTIONS = new Set(['select_source'])

function argError(message, code = 'INVALID_ARGUMENT') {
  return Object.assign(new Error(message), { code, outcome: 'NOT_APPLIED' })
}

function parseOperationId(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || !OP_ID_RE.test(value.trim())) {
    throw argError('operation_id must be 8-128 characters of ASCII letters, digits, dot, underscore or hyphen')
  }
  return value.trim()
}

function parseConflictResolution(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || !CONFLICT_RESOLUTIONS.has(value)) {
    throw argError('conflict_resolution must be "select_source"')
  }
  return value
}

/** Validate save arguments without touching storage. Evidence files are fingerprinted separately. */
export function validateSave(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw argError('save arguments must be an object')
  const key = keyOf(input.key)
  const title = text(input.title, 'title', LIMITS.title)
  const summary = text(input.summary, 'summary', LIMITS.summary)
  const evidence = text(input.evidence, 'evidence', LIMITS.evidence)
  if (!KINDS.includes(input.kind)) throw argError('kind must be fact, workflow or pitfall')
  assertNoObviousSecret(`${title}\n${summary}\n${evidence}`)
  if (!Array.isArray(input.files) || input.files.length > LIMITS.files) throw argError(`files must be an array of at most ${LIMITS.files} project-relative paths`)
  const files = [...new Set(input.files.map(file => text(file, 'file', LIMITS.path)))]
  let expected = 0
  if (Object.hasOwn(input, 'expected_revision') && input.expected_revision !== undefined) {
    if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0) {
      throw argError('expected_revision must be a nonnegative safe integer')
    }
    expected = input.expected_revision
  }
  let expectedToken = null
  if (Object.hasOwn(input, 'expected_revision_token') && input.expected_revision_token !== undefined) {
    if (typeof input.expected_revision_token !== 'string' || !input.expected_revision_token.trim()) {
      throw argError('expected_revision_token must be a non-empty string')
    }
    expectedToken = input.expected_revision_token.trim()
  }
  const operationId = parseOperationId(input.operation_id)
  const conflictResolution = parseConflictResolution(input.conflict_resolution)
  if (expected === 0) {
    if (expectedToken !== null) {
      throw argError('expected_revision_token cannot be combined with expected_revision 0')
    }
    if (conflictResolution !== null) {
      throw argError('conflict_resolution requires expected_revision and expected_revision_token for an existing source')
    }
  } else if (expectedToken === null) {
    throw argError(
      'Updating or migrating an existing memory requires expected_revision_token; search the key again to obtain a current revision_token',
      'REVISION_TOKEN_REQUIRED',
    )
  }
  return { key, title, kind: input.kind, summary, evidence, files, expected, expectedToken, operationId, conflictResolution }
}

export function validateForget(key, revision, options = {}) {
  const validKey = keyOf(key)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw argError('expected_revision must be a positive safe integer')
  }
  const rawToken = options?.expected_revision_token ?? options?.expectedRevisionToken
  let expectedToken = null
  if (rawToken !== undefined) {
    if (typeof rawToken !== 'string' || !rawToken.trim()) {
      throw argError('expected_revision_token must be a non-empty string')
    }
    expectedToken = rawToken.trim()
  }
  if (expectedToken === null) {
    throw argError(
      'Forgetting a memory requires expected_revision_token; search the key again to obtain a current revision_token',
      'REVISION_TOKEN_REQUIRED',
    )
  }
  const operationId = parseOperationId(options?.operation_id ?? options?.operationId)
  const conflictResolution = parseConflictResolution(options?.conflict_resolution ?? options?.conflictResolution)
  return { key: validKey, revision, expectedToken, operationId, conflictResolution }
}

const sha256 = data => createHash('sha256').update(data).digest('hex')

/** Path and content hash of one evidence file inside `checkoutDir`; contents are never stored. */
export async function fingerprint(checkoutDir, file) {
  const path = await realpath(resolve(checkoutDir, file))
  if (!inside(checkoutDir, path)) throw new Error('Evidence files must stay inside the current project')
  const info = await stat(path)
  if (!info.isFile() || info.size > LIMITS.evidenceBytes) throw new Error('Evidence must be a regular file no larger than 1 MiB')
  const data = await readFile(path)
  if (data.length > LIMITS.evidenceBytes) throw new Error('Evidence file grew beyond 1 MiB')
  return { path: relative(checkoutDir, path), sha256: sha256(data) }
}

/**
 * Why a record must not be recalled automatically, or null when it is current.
 * Expired records and records whose evidence changed in `checkoutDir` stay inspectable with include_stale.
 */
export async function staleness(record, checkoutDir, { ttlDays, now = Date.now() }) {
  const updated = Number(record.updated_at)
  if (!Number.isFinite(updated) || now - updated > ttlDays * DAY) return 'expired'
  let stale = null
  for (const file of Array.isArray(record.files) ? record.files : []) {
    try { if (typeof file?.path !== 'string' || (await fingerprint(checkoutDir, file.path)).sha256 !== file.sha256) stale = 'files-changed' }
    catch { return 'files-unavailable' }
  }
  return stale
}
