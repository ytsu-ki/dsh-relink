// Pure-filesystem Git repository and worktree layout probe. No subprocess is spawned.
// Distinguishes "resolved", "absent" (outside any repo) and "failed" (transient or broken
// pointer) so callers never fall back to guessing an orphan project identity.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { delay } from './async.js'

const TRANSIENT = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'EBUSY', 'EINTR', 'EIO', 'ETIMEDOUT'])
const ATTEMPTS = 3
const BACKOFF_MS = 20

class TransientProbeError extends Error {
  constructor(code) { super(code); this.code = code }
}

async function entryKind(path) {
  try {
    const info = await lstat(path)
    return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other'
  } catch (error) {
    if (TRANSIENT.has(error?.code)) throw new TransientProbeError(error.code)
    return 'none'
  }
}

async function readText(path) {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if (TRANSIENT.has(error?.code)) throw new TransientProbeError(error.code)
    return null
  }
}

function gitDirFromPointer(text, holder) {
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text)
  if (!match) return null
  const target = match[1]
  return isAbsolute(target) ? target : resolve(holder, target)
}

async function commonDirOf(gitDir) {
  const commondirPath = join(gitDir, 'commondir')
  const kind = await entryKind(commondirPath)
  if (kind !== 'file') return { commonDir: gitDir, hasCommonDirPointer: false }
  const pointer = (await readText(commondirPath))?.trim()
  if (!pointer) return { commonDir: null, hasCommonDirPointer: true }
  return { commonDir: isAbsolute(pointer) ? pointer : resolve(gitDir, pointer), hasCommonDirPointer: true }
}

async function isBare(commonDir) {
  const config = await readText(join(commonDir, 'config'))
  return config !== null && /^\s*bare\s*=\s*true\s*$/im.test(config)
}

async function looksLikeBareRepository(directory) {
  return (await entryKind(join(directory, 'HEAD'))) === 'file'
    && (await entryKind(join(directory, 'objects'))) === 'dir'
    && (await entryKind(join(directory, 'refs'))) === 'dir'
}

async function canonical(path) {
  try { return await realpath(path) }
  catch (error) {
    if (TRANSIENT.has(error?.code)) throw new TransientProbeError(error.code)
    return resolve(path)
  }
}

async function resolveLayout(current, gitDir, commonDir, hasCommonDirPointer) {
  if (!commonDir || (await entryKind(commonDir)) !== 'dir') {
    return { status: 'failed', reason: 'GIT_COMMON_DIR_MISSING' }
  }
  const canonicalCheckout = await canonical(current)
  const canonicalGitDir = await canonical(gitDir)
  const canonicalCommon = await canonical(commonDir)
  const bare = await isBare(canonicalCommon)
  let project = canonicalCheckout
  if (basename(canonicalCommon) === '.git') {
    project = await canonical(dirname(canonicalCommon))
  } else if (basename(canonicalCommon).startsWith('.') && bare) {
    project = await canonical(dirname(canonicalCommon))
  } else if (bare) {
    project = canonicalCommon
  } else if (hasCommonDirPointer) {
    project = canonicalCommon
  }
  return {
    status: 'resolved',
    project,
    checkoutRoot: canonicalCheckout,
    gitDir: canonicalGitDir,
    commonDir: canonicalCommon,
    bare,
    isWorktree: canonicalCheckout !== project,
  }
}

async function probeOnce(directory) {
  let current = resolve(directory)
  while (true) {
    const dotGit = join(current, '.git')
    const kind = await entryKind(dotGit)
    if (kind === 'dir') {
      const { commonDir, hasCommonDirPointer } = await commonDirOf(dotGit)
      return resolveLayout(current, dotGit, commonDir, hasCommonDirPointer)
    }
    if (kind === 'file') {
      const text = await readText(dotGit)
      const gitDir = text ? gitDirFromPointer(text, current) : null
      if (!gitDir || (await entryKind(gitDir)) !== 'dir') {
        return { status: 'failed', reason: 'GIT_POINTER_UNRESOLVED' }
      }
      const { commonDir, hasCommonDirPointer } = await commonDirOf(gitDir)
      return resolveLayout(current, gitDir, commonDir, hasCommonDirPointer)
    }
    if (await looksLikeBareRepository(current)) {
      return resolveLayout(current, current, current, false)
    }
    const parent = dirname(current)
    if (parent === current) return { status: 'absent' }
    current = parent
  }
}

/**
 * Resolve the Git layout containing `directory`.
 * Returns `{ status: 'resolved', project, checkoutRoot, gitDir, commonDir, bare, isWorktree }`
 * | `{ status: 'absent' }` | `{ status: 'failed', reason }`.
 */
export async function probeGitLayout(directory) {
  if (!directory) return { status: 'absent' }
  let last = 'UNKNOWN'
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) await delay(BACKOFF_MS * attempt)
    try { return await probeOnce(directory) }
    catch (error) { last = error instanceof TransientProbeError ? error.code : (error?.code || 'UNKNOWN') }
  }
  return { status: 'failed', reason: last }
}
