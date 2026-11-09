import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { worktreeAdd, worktreeRemove } from '../src/main/core/git'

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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-wt-'))
  origin = join(dir, 'origin.git')
  repo = join(dir, 'site')
  data = join(dir, 'data')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', origin])
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' })
  sh(repo, 'switch', '-q', '-c', 'trunk')
  commit(repo, 'a.md')
  sh(repo, 'push', '-q', '-u', 'origin', 'trunk')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('worktrees', () => {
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
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('origin/trunk')
  })

  it('uses the current HEAD when there is no remote', async () => {
    sh(repo, 'remote', 'remove', 'origin')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('HEAD')
    expect(existsSync(join(result.worktreePath, 'a.md'))).toBe(true)
  })

  it('serializes simultaneous adds on one repo', async () => {
    const all = await Promise.all([1, 2, 3, 4].map(n => worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: `t${n}`, shortId: 's' })))
    expect(new Set(all.map(each => each.branch)).size).toBe(4)
    for (const each of all) expect(existsSync(each.worktreePath)).toBe(true)
  })

  it('removes the worktree but keeps the branch unless asked', async () => {
    const first = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1' })
    writeFileSync(join(first.worktreePath, 'dirty.txt'), 'x')
    await worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, branch: first.branch })
    expect(existsSync(first.worktreePath)).toBe(false)
    expect(sh(repo, 'branch', '--list', first.branch)).not.toBe('')
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(first.worktreePath)

    const second = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'b', shortId: '2' })
    await worktreeRemove({ repoPath: repo, worktreePath: second.worktreePath, branch: second.branch, deleteBranch: true })
    expect(sh(repo, 'branch', '--list', second.branch)).toBe('')
  })
})
