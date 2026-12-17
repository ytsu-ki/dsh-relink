// Pure-filesystem Git repository and worktree layout probe. No subprocess is spawned.
// Distinguishes "resolved", "absent" (outside any repo) and "failed" (transient or broken
// pointer) so callers never fall back to guessing an orphan project identity.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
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

function entryKindSync(path) {
  try {
    const info = lstatSync(path)
    return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other'
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'none'
    throw error
  }
}

function readTextSync(path) {
  try { return readFileSync(path, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

function canonicalSync(path) {
  try { return realpathSync(path) }
  catch { return resolve(path) }
}

/** Synchronous pure-filesystem Git layout probe for canonical routing checks. Zero writes. */
export function probeGitLayoutSync(directory) {
  if (!directory) return { status: 'absent' }
  try {
    let current = resolve(directory)
    while (true) {
      const dotGit = join(current, '.git')
      const kind = entryKindSync(dotGit)
      let gitDir = null
      let hasCommonDirPointer = false
      let commonDir = null
      if (kind === 'dir') {
        gitDir = dotGit
      } else if (kind === 'file') {
        const text = readTextSync(dotGit)
        gitDir = text ? gitDirFromPointer(text, current) : null
        if (!gitDir || entryKindSync(gitDir) !== 'dir') {
          return { status: 'failed', reason: 'GIT_POINTER_UNRESOLVED' }
        }
      } else if (
        entryKindSync(join(current, 'HEAD')) === 'file'
        && entryKindSync(join(current, 'objects')) === 'dir'
        && entryKindSync(join(current, 'refs')) === 'dir'
      ) {
        gitDir = current
      }
      if (gitDir) {
        const commondirPath = join(gitDir, 'commondir')
        if (entryKindSync(commondirPath) === 'file') {
          hasCommonDirPointer = true
          const pointer = readTextSync(commondirPath)?.trim()
          commonDir = pointer ? (isAbsolute(pointer) ? pointer : resolve(gitDir, pointer)) : null
        } else {
          commonDir = gitDir
        }
        if (!commonDir || entryKindSync(commonDir) !== 'dir') {
          return { status: 'failed', reason: 'GIT_COMMON_DIR_MISSING' }
        }
        const canonicalCheckout = canonicalSync(current)
        const canonicalGitDir = canonicalSync(gitDir)
        const canonicalCommon = canonicalSync(commonDir)
        const config = readTextSync(join(canonicalCommon, 'config'))
        const bare = config !== null && /^\s*bare\s*=\s*true\s*$/im.test(config)
        let project = canonicalCheckout
        if (basename(canonicalCommon) === '.git') project = canonicalSync(dirname(canonicalCommon))
        else if (basename(canonicalCommon).startsWith('.') && bare) project = canonicalSync(dirname(canonicalCommon))
        else if (bare) project = canonicalCommon
        else if (hasCommonDirPointer) project = canonicalCommon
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
      const parent = dirname(current)
      if (parent === current) return { status: 'absent' }
      current = parent
    }
  } catch (error) {
    return { status: 'failed', reason: error?.code || 'UNKNOWN' }
  }
}

async function canonicalizeEvenIfMissing(targetPath) {
  try { return await realpath(targetPath) }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error
    const parent = dirname(targetPath)
    if (parent === targetPath) return resolve(targetPath)
    try { return join(await realpath(parent), basename(targetPath)) }
    catch { return resolve(targetPath) }
  }
}

/**
 * Discover all Git-registered linked worktrees belonging to `canonicalProject`.
 * Only inspects `<commonDir>/worktrees/*` and verifies `commondir` + live round-trip layout.
 * Never scans unrelated user directories; fails closed on unreadable admin metadata.
 */
export async function discoverGitWorktrees(canonicalProject, currentScope = null) {
  if (!canonicalProject || typeof canonicalProject !== 'string') {
    return { status: 'ok', worktrees: [] }
  }
  const found = new Set()
  const addIfDifferent = async path => {
    if (!path || path === canonicalProject) return
    const normalized = await canonicalizeEvenIfMissing(path)
    if (normalized && normalized !== canonicalProject) found.add(normalized)
  }

  const layout = await probeGitLayout(canonicalProject)
  if (layout.status === 'failed') {
    return { status: 'failed', reason: layout.reason }
  }
  if (layout.status === 'resolved' && layout.commonDir) {
    const worktreesDir = join(layout.commonDir, 'worktrees')
    let entries
    try {
      entries = await readdir(worktreesDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        return { status: 'failed', reason: error?.code || 'WORKTREES_UNREADABLE' }
      }
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const adminDir = join(worktreesDir, entry.name)
      const commondirPath = join(adminDir, 'commondir')
      let commonPtr
      try {
        commonPtr = (await readFile(commondirPath, 'utf8')).trim()
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        return { status: 'failed', reason: error?.code || 'WORKTREE_ADMIN_UNREADABLE' }
      }
      if (!commonPtr) return { status: 'failed', reason: 'WORKTREE_COMMONDIR_EMPTY' }
      const resolvedCommon = await canonical(isAbsolute(commonPtr) ? commonPtr : resolve(adminDir, commonPtr))
      if (resolvedCommon !== layout.commonDir) continue

      const gitdirFile = join(adminDir, 'gitdir')
      let gitdirText
      try {
        gitdirText = (await readFile(gitdirFile, 'utf8')).trim()
      } catch (error) {
        // Synthetic test worktrees may omit `<admin>/gitdir`; skip sibling discovery for them.
        if (error?.code === 'ENOENT') continue
        return { status: 'failed', reason: error?.code || 'WORKTREE_GITDIR_UNREADABLE' }
      }
      if (!gitdirText) return { status: 'failed', reason: 'WORKTREE_GITDIR_EMPTY' }
      const wtGitFile = isAbsolute(gitdirText) ? gitdirText : resolve(adminDir, gitdirText)
      const wtDir = dirname(wtGitFile)
      let wtExists = false
      try {
        const info = await lstat(wtDir)
        wtExists = info.isDirectory()
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          return { status: 'failed', reason: error?.code || 'WORKTREE_STAT_FAILED' }
        }
      }
      if (wtExists) {
        const wtLayout = await probeGitLayout(wtDir)
        if (wtLayout.status === 'failed') {
          return { status: 'failed', reason: wtLayout.reason }
        }
        if (wtLayout.status === 'resolved' && wtLayout.commonDir === layout.commonDir && wtLayout.project === canonicalProject) {
          await addIfDifferent(wtLayout.checkoutRoot)
        }
      } else {
        // Pruned/removed worktree: still registered to this commonDir, keep for legacy DB/Vault probing.
        await addIfDifferent(wtDir)
      }
    }
  }

  if (currentScope?.checkoutDir && currentScope.checkoutDir !== canonicalProject) {
    const wtLayout = await probeGitLayout(currentScope.checkoutDir)
    if (wtLayout.status === 'failed') {
      return { status: 'failed', reason: wtLayout.reason }
    }
    if (wtLayout.status === 'resolved' && wtLayout.project === canonicalProject) {
      await addIfDifferent(wtLayout.checkoutRoot)
    }
  }

  return { status: 'ok', worktrees: [...found].sort() }
}
