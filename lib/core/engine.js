// Shared MemoryEngine contract, unified write-permission gate, opt-in matching and outbound
// secret screening. Keeps the adapter decoupled so future engines can plug in beside LocalEngine.
import { homedir } from 'node:os'
import { join, normalize, relative, sep, isAbsolute } from 'node:path'
import { MemoryUnavailable } from './errors.js'

/** Expand a leading "~" and normalize without a trailing path separator. */
export function normalizeConfiguredPath(dir, home = homedir()) {
  if (!dir || typeof dir !== 'string') return ''
  const expanded = dir === '~' ? home : dir.startsWith('~/') || dir.startsWith('~\\') ? join(home, dir.slice(2)) : dir
  return normalize(expanded).replace(new RegExp(`\\${sep}+$`), '') || sep
}

function pathWithin(candidate, root, platform = process.platform) {
  if (!candidate || !root) return false
  const left = platform === 'win32' ? candidate.toLowerCase() : candidate
  const right = platform === 'win32' ? root.toLowerCase() : root
  const rel = relative(right, left)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Whether memory is allowed for `scope` under opt-in settings.
 * When `optInOnly` is false (default), every local project is opted in.
 * When true, either the shared project root or the active checkout root must match an entry.
 */
export function isOptedIn(scope, { optInOnly = false, optInPaths = [], home = homedir() } = {}) {
  if (!optInOnly) return true
  if (!scope || scope.remote) return false
  const candidates = [scope.project, scope.checkoutDir].filter(Boolean).map(p => normalize(p))
  if (!candidates.length) return false
  return optInPaths.some(raw => {
    const configured = normalizeConfiguredPath(raw, home)
    return configured && candidates.some(candidate => pathWithin(candidate, configured))
  })
}

/** Whether `actor` represents a delegated worker/subagent that must not mutate shared memory. */
export function isSubagentActor(actor) {
  if (!actor || typeof actor !== 'object') return false
  return actor.origin === 'subagent' || (Number(actor.delegationDepth) || 0) > 0
}

/**
 * Single authoritative write gate called before ANY storage mutation (save, forget, journal,
 * replay or command). Throws MemoryUnavailable with a machine-readable code on refusal.
 */
export function assertWriteAllowed({ scope, actor = null, policy = {}, kind = 'write', configurationError = null }) {
  if (configurationError) {
    throw new MemoryUnavailable(`Project memory configuration is invalid: ${configurationError}`, 'CONFIGURATION_ERROR')
  }
  if (policy.readOnly) {
    throw new MemoryUnavailable('Project memory is in read-only mode', 'READ_ONLY')
  }
  if (!scope || scope.remote || !scope.project) {
    throw new MemoryUnavailable('Project memory does not support writing on a remote execution host', 'REMOTE_HOST_UNSUPPORTED')
  }
  if (policy.optInOnly && !isOptedIn(scope, policy)) {
    throw new MemoryUnavailable('Project memory is disabled for this path under optInOnly', 'PROJECT_NOT_OPTED_IN')
  }
  if (isSubagentActor(actor)) {
    throw new MemoryUnavailable('Workers report findings to the parent; only the parent saves or removes shared memory', 'SUBAGENT_WRITE_FORBIDDEN')
  }
  if (kind === 'journal' && !policy.captureTaskRecords) {
    throw new MemoryUnavailable('Automatic task record capture is disabled', 'CAPTURE_DISABLED')
  }
}

/**
 * Screen any outbound payload (queries, embeddings, LLM consolidation prompts, remote retains)
 * through the configured SecretScanner before it leaves the local process. Fails closed.
 */
export async function screenOutbound(scanner, payload, signal) {
  if (!scanner) throw new MemoryUnavailable('Secret scanner is unavailable', 'SCANNER_UNAVAILABLE')
  await scanner.policy(signal)
  if (typeof payload === 'string') return scanner.sanitize(payload, signal, false)
  return scanner.sanitizeObject(payload, signal)
}

/**
 * Base contract for pluggable memory engines (`local` today; remote/federated engines later).
 * Every engine implements search, save, forget, recordTurn, status and close.
 */
export class MemoryEngine {
  constructor(name) { this.engine = name }
  async search() { throw new Error(`${this.engine}.search is not implemented`) }
  async save() { throw new Error(`${this.engine}.save is not implemented`) }
  async forget() { throw new Error(`${this.engine}.forget is not implemented`) }
  async recordTurn() { throw new Error(`${this.engine}.recordTurn is not implemented`) }
  status() { return { engine: this.engine } }
  async close() {}
}
