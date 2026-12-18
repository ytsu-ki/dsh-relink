// Opaque revision credentials and non-credential recall version identities.
// Tokens bind store epoch, canonical project digest, key, physical source backend/slot,
// optional physical relative-path digest (for Markdown files), generation, numeric revision
// and full content digest. No raw paths or note text are stored.
import { createHash } from 'node:crypto'

export const TOKEN_PREFIX = 'rt1.'
export const VERSION_PREFIX = 'v1:'
export const PRE_LEDGER_EPOCH = 'pre'

const HEX64 = /^[0-9a-f]{64}$/
const BACKENDS = new Set(['sqlite', 'markdown'])

export function digestHex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sqliteRowDigest(row) {
  return digestHex(JSON.stringify([
    String(row.project ?? ''),
    String(row.key ?? ''),
    Number(row.revision),
    String(row.title ?? ''),
    String(row.kind ?? ''),
    String(row.summary ?? ''),
    String(row.evidence ?? ''),
    String(row.files ?? '[]'),
    String(row.source_session ?? ''),
    Number(row.updated_at),
  ]))
}

export function sqliteFtsDigest(titleTokens, bodyTokens) {
  return digestHex(JSON.stringify([String(titleTokens ?? ''), String(bodyTokens ?? '')]))
}

export function legacyGenerationId(backend, slotProject, key, contentDigest, relPath = '') {
  const parts = relPath ? `${backend}\0${slotProject}\0${relPath}\0${key}\0${contentDigest}` : `${backend}\0${slotProject}\0${key}\0${contentDigest}`
  return `leg:${digestHex(parts).slice(0, 32)}`
}

export function preLedgerGenerationId(backend, slotProject, key, contentDigest, relPath = '') {
  const parts = relPath ? `${backend}\0${slotProject}\0${relPath}\0${key}\0${contentDigest}` : `${backend}\0${slotProject}\0${key}\0${contentDigest}`
  return `pre:${digestHex(parts).slice(0, 32)}`
}

export function encodeRevisionToken({
  storeEpoch,
  projectDigest,
  key,
  backend,
  slotDigest,
  relPathDigest = '',
  legacy,
  generation,
  revision,
  contentDigest,
}) {
  const payload = {
    v: 1,
    eg: String(storeEpoch || PRE_LEDGER_EPOCH),
    pk: String(projectDigest),
    k: String(key),
    bk: String(backend),
    sk: String(slotDigest),
    ...(relPathDigest ? { fp: String(relPathDigest) } : {}),
    lg: legacy ? 1 : 0,
    g: String(generation),
    r: Number(revision),
    cv: String(contentDigest),
  }
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeRevisionToken(token) {
  if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null
  const encoded = token.slice(TOKEN_PREFIX.length)
  if (!encoded || encoded.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed)
  const hasFp = Object.hasOwn(parsed, 'fp')
  if (keys.length !== (hasFp ? 11 : 10)) return null
  if (parsed.v !== 1) return null
  if (typeof parsed.eg !== 'string' || !parsed.eg || parsed.eg.length > 128) return null
  if (typeof parsed.pk !== 'string' || !HEX64.test(parsed.pk)) return null
  if (typeof parsed.k !== 'string' || !parsed.k || parsed.k.length > 120) return null
  if (!BACKENDS.has(parsed.bk)) return null
  if (typeof parsed.sk !== 'string' || !HEX64.test(parsed.sk)) return null
  if (hasFp && (typeof parsed.fp !== 'string' || !HEX64.test(parsed.fp))) return null
  if (parsed.lg !== 0 && parsed.lg !== 1) return null
  if (typeof parsed.g !== 'string' || !parsed.g || parsed.g.length > 128) return null
  if (typeof parsed.r !== 'number' || !Number.isSafeInteger(parsed.r) || parsed.r < 1) return null
  if (typeof parsed.cv !== 'string' || !HEX64.test(parsed.cv)) return null
  return {
    version: 1,
    storeEpoch: parsed.eg,
    projectDigest: parsed.pk,
    key: parsed.k,
    backend: parsed.bk,
    slotDigest: parsed.sk,
    relPathDigest: hasFp ? parsed.fp : '',
    legacy: parsed.lg === 1,
    generation: parsed.g,
    revision: parsed.r,
    contentDigest: parsed.cv,
  }
}

/** Non-credential identity for recall deduplication (distinct from revision_token). */
export function makeVersionId({ storeEpoch, backend, slotDigest, relPathDigest = '', legacy, generation, revision, contentDigest }) {
  return VERSION_PREFIX + digestHex(JSON.stringify([
    String(storeEpoch || PRE_LEDGER_EPOCH),
    String(backend),
    String(slotDigest),
    ...(relPathDigest ? [String(relPathDigest)] : []),
    legacy ? 1 : 0,
    String(generation),
    Number(revision),
    String(contentDigest),
  ])).slice(0, 32)
}
