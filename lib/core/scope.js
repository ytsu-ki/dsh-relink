// Project identity and active checkout resolution.
// Separates shared memory identity (`project`) from the active checkout (`checkoutDir`) so linked
// Git worktrees share project memory while fingerprinting evidence files against their own branch.
// Remote execution hosts fail closed instead of inspecting local paths.
import { realpath, stat } from 'node:fs/promises'
import { dirname, relative, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import { probeGitLayout } from './git-layout.js'
import { MemoryUnavailable } from './errors.js'

export const inside = (root, path) => {
  const p = relative(root, path)
  return p !== '' && p !== '..' && !p.startsWith(`..${sep}`) && !isAbsolute(p)
}

/** Normalize either a plain project string or a full scope object into a consistent scope shape. */
export function normalizeScope(scopeOrProject) {
  if (typeof scopeOrProject === 'string') {
    return { host: 'local', remote: false, project: scopeOrProject, checkoutDir: scopeOrProject, cwd: scopeOrProject, source: 'explicit' }
  }
  if (!scopeOrProject || typeof scopeOrProject !== 'object') {
    throw new MemoryUnavailable('Project memory scope is unavailable', 'PROJECT_SCOPE_UNAVAILABLE')
  }
  if (scopeOrProject.remote) {
    return {
      host: String(scopeOrProject.host || 'remote'),
      remote: true,
      project: null,
      checkoutDir: null,
      cwd: scopeOrProject.cwd ?? null,
      source: 'remote-unsupported',
    }
  }
  const project = scopeOrProject.project
  const checkoutDir = scopeOrProject.checkoutDir ?? project
  return {
    host: scopeOrProject.host ?? 'local',
    remote: false,
    project,
    checkoutDir,
    cwd: scopeOrProject.cwd ?? checkoutDir,
    source: scopeOrProject.source ?? 'explicit',
    ...(scopeOrProject.warning ? { warning: scopeOrProject.warning, ignored_git_root: scopeOrProject.ignored_git_root } : {}),
  }
}

export async function projectScope(cwd, { projectRoot: explicit = '', home = homedir(), host = null } = {}) {
  if (host && host !== 'local') {
    const hostId = typeof host === 'string' ? host : String(host.id || 'remote')
    const remoteCwd = typeof host === 'object' && typeof host.cwd === 'string' ? host.cwd : cwd
    return { host: hostId, remote: true, project: null, checkoutDir: null, cwd: remoteCwd ?? null, source: 'remote-unsupported' }
  }
  if (!cwd || typeof cwd !== 'string') throw new MemoryUnavailable('Working directory is unavailable', 'PROJECT_SCOPE_UNAVAILABLE')
  const start = await realpath(cwd)
  if (!(await stat(start)).isDirectory()) throw new Error('Working directory is not a directory')
  if (explicit) {
    if (!isAbsolute(explicit)) throw new Error('projectRoot must be absolute')
    const root = await realpath(explicit)
    if (!(await stat(root)).isDirectory()) throw new Error('projectRoot must be a directory')
    if (relative(root, start) === '' || inside(root, start)) {
      return { host: 'local', remote: false, project: root, checkoutDir: root, cwd: start, source: 'explicit' }
    }
  }
  const userHome = await realpath(home).catch(() => home)
  const layout = await probeGitLayout(start)
  if (layout.status === 'failed') {
    throw new MemoryUnavailable(`Unable to resolve Git project scope (${layout.reason})`, 'PROJECT_SCOPE_UNAVAILABLE')
  }
  if (layout.status === 'resolved') {
    const parent = dirname(layout.project)
    const broad = parent === layout.project || relative(userHome, layout.project) === ''
    if (broad) {
      return { host: 'local', remote: false, project: start, checkoutDir: start, cwd: start, source: 'cwd', warning: 'broad-git-root-ignored', ignored_git_root: layout.project }
    }
    return {
      host: 'local',
      remote: false,
      project: layout.project,
      checkoutDir: layout.checkoutRoot,
      cwd: start,
      source: layout.isWorktree ? 'git-worktree' : 'git',
    }
  }
  return { host: 'local', remote: false, project: start, checkoutDir: start, cwd: start, source: 'cwd' }
}

export async function projectRoot(cwd, options) { return (await projectScope(cwd, options)).project }
