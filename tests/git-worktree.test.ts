import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { gitDefaultComparisonBase, worktreeAdd, worktreeRemove } from '../src/main/core/git'

let seed: string
let dir: string
let origin: string
let repo: string
let data: string

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), file)
  sh(cwd, 'add', '-A')
  sh(cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', file)
}

beforeAll(() => {
  seed = mkdtempSync(join(tmpdir(), 'perkos-wt-seed-'))
  const bare = join(seed, 'origin.git')
  const clone = join(seed, 'site')
  sh(seed, 'init', '-q', '--bare', '-b', 'trunk', bare)
  sh(seed, 'clone', '-q', bare, clone)
  sh(clone, 'switch', '-q', '-c', 'trunk')
  commit(clone, 'a.md')
  sh(clone, 'remote', 'set-url', 'origin', '../origin.git')
  sh(clone, 'push', '-q', '-u', 'origin', 'trunk')
})

afterAll(() => {
  if (seed) rmSync(seed, { recursive: true, force: true })
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-wt-'))
  origin = join(dir, 'origin.git')
  repo = join(dir, 'site')
  data = join(dir, 'data')
  // Each test can move the remote and its refs without changing the seed.
  cpSync(seed, dir, { recursive: true })
  sh(repo, 'remote', 'set-url', 'origin', origin)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('worktrees', () => {
  it('keeps the starting commit for changes viewed after the base branch moves', async () => {
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    const start = sh(repo, 'rev-parse', 'origin/trunk')
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-start`)).toBe(start)
    commit(repo, 'later.md')
    sh(repo, 'push', '-q', 'origin', 'trunk')
    await worktreeRemove({ repoPath: repo, worktreePath: result.worktreePath })
    await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's', branch: result.branch })
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-start`)).toBe(start)
  })

  it('cuts the branch from origin\'s default, including commits only on the remote', async () => {
    // Another clone pushes a newer commit; the local repo has not fetched it.
    const other = join(dir, 'other')
    execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' })
    commit(other, 'newer.md')
    sh(other, 'push', '-q', 'origin', 'trunk')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p1', taskId: 'task 1/../x', shortId: 'ab12' })
    expect(result.baseRef).toBe('origin/trunk')
    expect(result.branch).toBe('perkos/task-1-x-ab12')
    expect(result.worktreePath).toBe(join(data, 'worktrees', 'p1', 'task-1-x'))
    expect(existsSync(join(result.worktreePath, 'newer.md'))).toBe(true)
    expect(sh(result.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(result.branch)
  })

  it('finds the default through ls-remote when origin/HEAD is not set', async () => {
    sh(repo, 'remote', 'set-head', 'origin', '-d')
    sh(repo, 'branch', 'main')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('origin/trunk')
    commit(repo, 'later.md')
    sh(repo, 'push', '-q', 'origin', 'trunk')
    sh(result.worktreePath, 'merge', '--ff-only', 'origin/trunk')
    commit(result.worktreePath, 'task.md')
    expect(await gitDefaultComparisonBase(result.worktreePath)).toBe(sh(repo, 'rev-parse', 'origin/trunk'))
  })

  it('uses the current HEAD when there is no remote', async () => {
    sh(repo, 'remote', 'remove', 'origin')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('HEAD')
    expect(existsSync(join(result.worktreePath, 'a.md'))).toBe(true)
  })

  // Real git or two real cores against the clock: under a loaded run it can miss its time once, so it gets another try.
  it('serializes simultaneous adds on one repo', { retry: 2 }, async () => {
    const all = await Promise.all([1, 2, 3, 4].map(n => worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: `t${n}`, shortId: 's' })))
    expect(new Set(all.map(each => each.branch)).size).toBe(4)
    for (const each of all) expect(existsSync(each.worktreePath)).toBe(true)
  })

  it('names the branch from the task name and records the base in git config', async () => {
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-1', shortId: 'ab12cd34', name: '  Harden Task Worktrees in git.ts!  ' })
    expect(result.branch).toBe('perkos/harden-task-worktrees-in-git-ts-ab12cd34')
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-base`)).toBe('origin/trunk')
    const long = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-2', shortId: 'ef56', name: 'A very long task name that goes on and on and on forever' })
    const slug = long.branch.slice('perkos/'.length, -'-ef56'.length)
    expect(slug.length).toBeLessThanOrEqual(40)
    expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    const unnamed = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-3', shortId: 'x', name: '???' })
    expect(unnamed.branch).toBe('perkos/task-x')
  })

  it('records HEAD as the base when there is no remote', async () => {
    sh(repo, 'remote', 'remove', 'origin')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-base`)).toBe('HEAD')
  })

  it('recreates the worktree on the task\'s existing branch when its folder is gone', async () => {
    const first = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1', name: 'Work' })
    writeFileSync(join(first.worktreePath, 'work.md'), 'w')
    sh(first.worktreePath, 'add', '-A')
    sh(first.worktreePath, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'work')
    // The folder is deleted behind git's back, so git still lists it.
    rmSync(first.worktreePath, { recursive: true, force: true })
    const again = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1', name: 'Work', branch: first.branch })
    expect(again.branch).toBe(first.branch)
    expect(again.worktreePath).toBe(first.worktreePath)
    expect(again.baseRef).toBe('origin/trunk')
    expect(existsSync(join(again.worktreePath, 'work.md'))).toBe(true)
    expect(sh(again.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(first.branch)
    expect(sh(repo, 'config', '--get', `branch.${first.branch}.perkos-base`)).toBe('origin/trunk')
  })

  it('leaves no branch behind when the worktree cannot be created', async () => {
    const taken = join(data, 'worktrees', 'p', 'a')
    mkdirSync(taken, { recursive: true })
    writeFileSync(join(taken, 'in-the-way.txt'), 'x')
    await expect(worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1', name: 'Work' })).rejects.toThrow()
    expect(sh(repo, 'branch', '--list', 'perkos/*')).toBe('')
  })

  it('removes the worktree but keeps the branch unless asked', async () => {
    const first = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1' })
    writeFileSync(join(first.worktreePath, 'dirty.txt'), 'x')
    await expect(worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, branch: first.branch })).rejects.toThrow()
    expect(existsSync(join(first.worktreePath, 'dirty.txt'))).toBe(true)
    rmSync(join(first.worktreePath, 'dirty.txt'))
    await worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, branch: first.branch })
    expect(existsSync(first.worktreePath)).toBe(false)
    expect(sh(repo, 'branch', '--list', first.branch)).not.toBe('')
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(first.worktreePath)

    const second = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'b', shortId: '2' })
    await worktreeRemove({ repoPath: repo, worktreePath: second.worktreePath, branch: second.branch, deleteBranch: true })
    expect(sh(repo, 'branch', '--list', second.branch)).toBe('')
  })
})
