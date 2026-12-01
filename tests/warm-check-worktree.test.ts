import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as gitModule from '../src/main/core/git'
import { WarmCheckWorktrees, warmSetupIdentity, type CheckWorktreeLease } from '../src/main/core/warm-check-worktree'

let dir: string, repo: string, path: string, base: string, tree: string
let pool: WarmCheckWorktrees
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const discard = async (lease: CheckWorktreeLease) => { sh(repo, 'worktree', 'remove', '--force', lease.path) }
const take = (from = pool, project = 'project') => from.take(repo, project, repo, true, base, base, discard)
const write = (file: string, content: string) => writeFileSync(join(path, file), content)
const identity = async () => {
  const found = await warmSetupIdentity(path, repo, true)
  expect(found).toBeDefined()
  return found!
}
async function remember() {
  const lease = (await pool.identify(path, repo, 'project', repo, true, base))!
  await pool.rememberDependencies(lease, await identity(), tree)
  return lease
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'warm-check-test-'))
  repo = join(dir, 'repo')
  path = join(dir, 'check')
  mkdirSync(repo)
  sh(repo, 'init', '-q')
  sh(repo, 'config', 'user.name', 'Test')
  sh(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, '.gitignore'), 'ignored\n')
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture","version":"1.0.0"}')
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}')
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-qm', 'Base')
  base = sh(repo, 'rev-parse', 'HEAD')
  tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  sh(repo, 'worktree', 'add', '--detach', path, base)
  mkdirSync(join(path, 'node_modules'))
  write('node_modules/example', 'clean')
  symlinkSync('example', join(path, 'node_modules', 'internal-link'))
  pool = new WarmCheckWorktrees()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it('cleans tracked, staged, untracked and ignored changes and keeps dependencies in its own checkout', async () => {
  const lease = await remember()
  write('package.json', '{}')
  sh(path, 'add', 'package.json')
  write('untracked', 'leftover')
  write('ignored', 'leftover')
  mkdirSync(join(path, 'node_modules', '.vite'))
  write('node_modules/.vite/result', 'leftover')
  expect(await pool.release(lease, discard)).toBe(true)
  expect(await take(pool, 'different-project')).toBeUndefined()
  const next = await take()
  expect(next?.path).toBe(path)
  expect(await pool.useDependencies(next!, await identity())).toBe(true)
  expect(sh(path, 'status', '--porcelain', '--ignored')).toBe('?? node_modules/')
  expect(existsSync(join(path, 'node_modules', '.vite'))).toBe(false)
  expect(sh(repo, 'status', '--porcelain')).toBe('')
  expect(existsSync(join(repo, 'node_modules'))).toBe(false)
})

it('leases an idle checkout to only one concurrent caller', async () => {
  expect(await pool.release(await remember(), discard)).toBe(true)
  const leases = await Promise.all([take(), take(), take()])
  expect(leases.filter(Boolean).map(lease => lease?.path)).toEqual([path])
})

it.each(['lockfile', 'runtime', 'dependency content', 'dependency link'] as const)('drops dependencies on %s drift', async drift => {
  expect(await pool.release(await remember(), discard)).toBe(true)
  const next = (await take())!
  if (drift === 'lockfile') write('package-lock.json', '{"lockfileVersion":3,"packages":{}}')
  if (drift === 'runtime') vi.stubEnv('NODE_OPTIONS', '--no-warnings')
  if (drift === 'dependency content') write('node_modules/example', 'dirty')
  if (drift === 'dependency link') {
    rmSync(join(path, 'node_modules', 'example'))
    symlinkSync(join(repo, 'package.json'), join(path, 'node_modules', 'example'))
  }
  expect(await pool.useDependencies(next, await identity())).toBe(false)
  expect(existsSync(join(path, 'node_modules'))).toBe(false)
  expect(existsSync(join(repo, 'package.json'))).toBe(true)
})

it('discards a checkout when cleanup fails', async () => {
  const lease = await remember()
  const git = gitModule.git
  vi.spyOn(gitModule, 'git').mockImplementation((cwd, args, ...rest) =>
    args[0] === 'clean' ? Promise.resolve({ code: 1, stdout: '', stderr: 'cleanup failed' }) : git(cwd, args, ...rest))
  expect(await pool.release(lease, discard)).toBe(false)
  expect(await take()).toBeUndefined()
  expect(existsSync(path)).toBe(false)
  expect(sh(repo, 'worktree', 'list')).not.toContain(path)
})

it('discards a checkout that attached itself to a branch without resetting the branch', async () => {
  const lease = await remember()
  sh(path, 'switch', '-qc', 'task')
  write('task-file', 'task contents')
  sh(path, 'add', 'task-file')
  sh(path, 'commit', '-qm', 'Task change')
  const head = sh(path, 'rev-parse', 'HEAD')
  expect(await pool.release(lease, discard)).toBe(false)
  expect(sh(repo, 'rev-parse', 'refs/heads/task')).toBe(head)
  expect(existsSync(path)).toBe(false)
})

it('discards an idle checkout if ignored files appear after release', async () => {
  expect(await pool.release(await remember(), discard)).toBe(true)
  write('ignored', 'outside the lease')
  expect(await take()).toBeUndefined()
  expect(existsSync(path)).toBe(false)
})

it('refuses to unregister a path redirected to a task worktree', async () => {
  const lease = await remember()
  const task = join(dir, 'task')
  sh(repo, 'worktree', 'add', '-b', 'task', task, base)
  renameSync(path, path + '-moved')
  symlinkSync(task, path)
  await expect(pool.unregister(lease)).rejects.toThrow('Check worktree identity changed')
  expect(sh(repo, 'worktree', 'list')).toContain(task)
  expect(existsSync(join(task, 'package.json'))).toBe(true)
})

it('does not adopt any checkout after restart', async () => {
  expect(await pool.release(await remember(), discard)).toBe(true)
  expect(await take(new WarmCheckWorktrees())).toBeUndefined()
  expect((await take())?.path).toBe(path)
})

it('measures and removes only a clean, idle check copy for the finished project', async () => {
  const lease = await remember()
  const current = () => true
  expect(await pool.tidy('project', repo, current, false)).toBeUndefined()
  expect(await pool.release(lease, discard)).toBe(true)
  expect(await pool.tidy('another', repo, current, false)).toBeUndefined()
  expect(await pool.tidy('project', repo, () => false, false)).toBeUndefined()
  const preview = await pool.tidy('project', repo, current, true)
  expect(preview).toEqual({ path, bytes: expect.any(Number) })
  expect(preview!.bytes).toBeGreaterThan(0)
  write('ignored', 'keep this')
  expect(await pool.tidy('project', repo, current, false)).toBeUndefined()
  expect(existsSync(join(path, 'ignored'))).toBe(true)
  rmSync(join(path, 'ignored'))
  expect(await pool.tidy('project', repo, current, false)).toEqual(preview)
  expect(existsSync(path)).toBe(false)
  expect(sh(repo, 'worktree', 'list')).not.toContain(path)
})
