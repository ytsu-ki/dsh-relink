// Cross-process coordination for standalone Markdown writers, and crash-safe moves that
// survive a vault and state directory on different volumes without exposing partial copies.
import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, writeFile, unlink, rename, link, lstat, stat } from 'node:fs/promises'
import { delay } from '../core/async.js'

const STALE_MS = 30_000
const sha256 = data => createHash('sha256').update(data).digest('hex')

const alive = pid => {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' }
}

/**
 * Hold the `lock` file (exclusive create) while `operation` runs. A lock whose holder process is
 * gone, or that is older than 30 seconds, is taken over. External editors do not take this lock.
 */
export async function withFileLock(lock, operation, { signal, waitMs = 10_000 } = {}) {
  const started = Date.now()
  let handle
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try { handle = await open(lock, 'wx', 0o600); break }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      let holder = null
      try { holder = JSON.parse(await readFile(lock, 'utf8')) } catch { /* Partially written or removed lock. */ }
      const info = await stat(lock).catch(() => null)
      const abandoned = info && (Date.now() - info.mtimeMs > STALE_MS || (Number.isSafeInteger(holder?.pid) && holder.pid !== process.pid && !alive(holder.pid)))
      if (abandoned) { await unlink(lock).catch(() => {}); continue }
      if (Date.now() - started > waitMs) throw Object.assign(new Error('Another writer holds this memory note; search again and retry'), { code: 'NOTE_LOCKED' })
      await delay(Math.min(200, 10 * 2 ** Math.min(attempt, 4)), signal)
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
    await handle.close(); handle = null
    return await operation()
  } finally {
    await handle?.close().catch(() => {})
    await unlink(lock).catch(() => {})
  }
}

/**
 * Atomic same-volume rename, falling back on EXDEV to:
 * write staging temp next to target -> verify SHA-256 -> exclusively publish target ->
 * re-verify source SHA-256 -> remove source.
 */
export async function moveFile(source, target, {
  renameFile = rename,
  linkFile = link,
  expectedDigest = null,
  stagingPath = null,
  onPhase = null,
} = {}) {
  try {
    await renameFile(source, target)
    return { method: 'rename' }
  } catch (error) {
    if (error.code !== 'EXDEV') throw error
    const sourceBytes = await readFile(source)
    const sourceDigest = sha256(sourceBytes)
    if (expectedDigest && sourceDigest !== expectedDigest) {
      throw Object.assign(new Error('Source file changed before cross-volume move'), { code: 'REVISION_CONFLICT', outcome: 'NOT_APPLIED' })
    }
    const staging = stagingPath || `${target}.${randomUUID()}.tmp`
    await unlink(staging).catch(err => { if (err.code !== 'ENOENT') throw err })
    try {
      await writeFile(staging, sourceBytes, { flag: 'wx', mode: 0o600 })
      const stagedBytes = await readFile(staging)
      if (sha256(stagedBytes) !== sourceDigest) {
        throw Object.assign(new Error('Staged cross-volume copy failed verification'), { code: 'COPY_VERIFICATION_FAILED', outcome: 'NOT_APPLIED' })
      }
      if (onPhase) await onPhase('after-crossvol-stage', { source, target, staging })
      try {
        await linkFile(staging, target)
      } catch (linkError) {
        if (linkError.code === 'EEXIST') throw linkError
        if (linkError.code === 'EXDEV' || linkError.code === 'EPERM' || linkError.code === 'ENOTSUP' || linkError.code === 'EOPNOTSUPP') {
          const exists = await lstat(target).then(() => true, err => err.code === 'ENOENT' ? false : Promise.reject(err))
          if (exists) throw Object.assign(new Error('Target file already exists'), { code: 'EEXIST' })
          await rename(staging, target)
        } else {
          throw linkError
        }
      }
      if (onPhase) await onPhase('after-crossvol-publish', { source, target, staging })
    } finally {
      await unlink(staging).catch(err => { if (err.code !== 'ENOENT') throw err })
    }
    const recheck = await readFile(source)
    if (sha256(recheck) !== sourceDigest) {
      throw Object.assign(new Error('Source file changed during cross-volume move; source preserved'), { code: 'OUTCOME_UNKNOWN', outcome: 'OUTCOME_UNKNOWN' })
    }
    if (onPhase) await onPhase('before-crossvol-unlink', { source, target })
    await unlink(source)
    if (onPhase) await onPhase('after-crossvol-unlink', { source, target })
    return { method: 'cross-volume-copy', digest: sourceDigest }
  }
}
