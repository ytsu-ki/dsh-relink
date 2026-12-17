// Project identity rules, linked worktree resolution, remote-host fail-closed and evidence containment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { projectRoot, projectScope } from '../lib/core/scope.js'
import { workspace, memoryService, fact } from './helpers.js'

test('project scope follows Git roots, symlinks and linked Git worktrees without spawning git', async t => {
  const w = await workspace(t)
  await mkdir(join(w.project, 'src', 'deep'), { recursive: true })
  const mainScope = await projectScope(join(w.project, 'src', 'deep'))
  assert.equal(mainScope.project, w.project)
  assert.equal(mainScope.checkoutDir, w.project)
  assert.equal(mainScope.source, 'git')
  assert.equal(mainScope.host, 'local')

  await symlink(w.project, join(w.dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await projectRoot(join(w.dir, 'alias')), w.project, 'aliases resolve to the canonical path')

  // Real linked worktree layout: <main>/.git/worktrees/feat + commondir pointing back to <main>/.git.
  const wtAdmin = join(w.project, '.git', 'worktrees', 'feat')
  const worktree = join(w.dir, 'worktree-feat')
  await mkdir(wtAdmin, { recursive: true })
  await writeFile(join(wtAdmin, 'commondir'), '../..\n')
  await mkdir(join(worktree, 'nested'), { recursive: true })
  await writeFile(join(worktree, '.git'), `gitdir: ${wtAdmin}\n`)

  const wtScope = await projectScope(join(worktree, 'nested'))
  assert.equal(wtScope.project, w.project, 'linked worktree shares the main repository memory identity')
  assert.equal(wtScope.checkoutDir, worktree, 'linked worktree keeps its own checkout directory for evidence')
  assert.equal(wtScope.source, 'git-worktree')
  assert.equal(wtScope.host, 'local')

  // Broken/pruned .git pointer fails closed instead of guessing an orphan project.
  const broken = join(w.dir, 'broken-wt')
  await mkdir(broken, { recursive: true })
  await writeFile(join(broken, '.git'), 'gitdir: /nonexistent-pruned-worktree-admin\n')
  await assert.rejects(projectScope(broken), error => error.code === 'PROJECT_SCOPE_UNAVAILABLE')
})

test('same-basename repositories stay strictly isolated by canonical path', async t => {
  const w = await workspace(t)
  const clientA = join(w.dir, 'client-a', 'api')
  const clientB = join(w.dir, 'client-b', 'api')
  await mkdir(join(clientA, '.git'), { recursive: true })
  await mkdir(join(clientB, '.git'), { recursive: true })
  const scopeA = await projectScope(clientA)
  const scopeB = await projectScope(clientB)
  assert.notEqual(scopeA.project, scopeB.project)
  assert.equal(scopeA.project, clientA)
  assert.equal(scopeB.project, clientB)
})

test('remote execution host fails closed without touching local filesystem', async () => {
  const scope = await projectScope('/nonexistent-remote-only/project', { host: { id: 'ssh:prod', cwd: '/srv/remote/api' } })
  assert.deepEqual(scope, {
    host: 'ssh:prod',
    remote: true,
    project: null,
    checkoutDir: null,
    cwd: '/srv/remote/api',
    source: 'remote-unsupported',
  })
})

test('home or root Git repositories never merge unrelated directories; explicit roots are bounded', async t => {
  const w = await workspace(t), home = w.dir
  await mkdir(join(home, '.git'))
  const a = join(home, 'notes-a'), b = join(home, 'notes-b')
  await mkdir(join(a, 'nested'), { recursive: true }); await mkdir(b)
  const broad = await projectScope(a, { home })
  assert.equal(broad.project, a)
  assert.equal(broad.checkoutDir, a)
  assert.equal(broad.source, 'cwd')
  assert.equal(broad.warning, 'broad-git-root-ignored')
  assert.equal(broad.ignored_git_root, home)
  assert.equal(await projectRoot(b, { home }), b)
  assert.equal((await projectScope(w.project, { home })).source, 'git', 'nested repositories keep their identity')
  assert.equal(await projectRoot(join(a, 'nested'), { home, projectRoot: a }), a)
  const alias = join(home, 'explicit-alias')
  await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await projectRoot(join(a, 'nested'), { home, projectRoot: alias }), a, 'explicit roots use canonical paths')
  assert.equal(await projectRoot(b, { home, projectRoot: a }), b, 'an explicit root never absorbs unrelated directories')
  assert.equal((await projectScope(a, { home, projectRoot: home })).source, 'explicit')
  await assert.rejects(projectScope(a, { home, projectRoot: 'relative' }), /absolute/)
})

test('evidence files cannot escape the checkout through traversal or symlinks', async t => {
  const w = await workspace(t), service = memoryService(t, w, 'sqlite')
  await writeFile(join(w.other, 'outside'), 'private')
  await assert.rejects(service.save(w.project, { ...fact, files: ['../other/outside'] }, 's'), /inside/)
  await t.test('file symlink evidence cannot escape', async sub => {
    try { await symlink(join(w.other, 'outside'), join(w.project, 'escape'), 'file') }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
      sub.skip('File symlinks require Windows developer mode; junction and traversal checks still run')
      return
    }
    await assert.rejects(service.save(w.project, { ...fact, files: ['escape'] }, 's'), /inside/)
  })
})
