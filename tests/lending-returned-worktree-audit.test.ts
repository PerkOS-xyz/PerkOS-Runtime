import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { borrowedWorktreeTask, taskWorktreePaths, worktreeAdd } from '../src/main/core/git'
import { createLendingBundle } from '../src/main/plugins/lending/bundle'
import { testCheckout } from './shared-data'

it('preserves a returned lending checkout and requires a different path for the next branch', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-lending-returned-worktree-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir)
  const repoPath = testCheckout(dir)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(repoPath, 'remote', 'remove', 'origin')
  writeFileSync(join(repoPath, 'feature.txt'), 'original base\n')
  git(repoPath, 'add', 'feature.txt')
  git(repoPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Original')
  const commit = git(repoPath, 'rev-parse', 'HEAD')
  const startAt = { ref: 'main', commit }
  const prior = { repoPath, dataDir, projectId: 'demo', taskId: 'returned-task', shortId: 'returned', startAt,
    branch: 'perkos/borrowed-e29877ab-f823-47cf-9195-ad757caf165e' }
  const old = await worktreeAdd(prior)
  const oldFile = join(old.worktreePath, 'feature.txt')
  writeFileSync(oldFile, 'returned review contents\n')

  const nextBranch = 'perkos/borrowed-04d8f9fb-a634-4e24-8d35-1aa2b32170d4'
  await expect(worktreeAdd({ ...prior, branch: nextBranch })).rejects.toThrow('off its expected task branch')
  expect(git(old.worktreePath, 'branch', '--show-current')).toBe(prior.branch)
  expect(readFileSync(oldFile, 'utf8')).toBe('returned review contents\n')

  await expect(worktreeAdd({ ...prior, borrowedCheckout: true })).resolves.toEqual({ ...old, retained: true })
  const fresh = await worktreeAdd({ ...prior, branch: nextBranch, borrowedCheckout: true })
  expect(fresh.worktreePath).not.toBe(old.worktreePath)
  expect(taskWorktreePaths(dataDir, prior.projectId, prior.taskId, undefined, nextBranch)).toContain(fresh.worktreePath)
  expect(borrowedWorktreeTask(fresh.worktreePath.split('/').at(-1)!)).toEqual({ taskId: prior.taskId, branch: nextBranch })
  expect(git(fresh.worktreePath, 'rev-parse', 'HEAD')).toBe(commit)
  expect(readFileSync(join(fresh.worktreePath, 'feature.txt'), 'utf8')).toBe('original base\n')
  expect(readFileSync(oldFile, 'utf8')).toBe('returned review contents\n')
  await expect(worktreeAdd({ ...prior, branch: nextBranch, borrowedCheckout: true })).resolves.toEqual({ ...fresh, retained: true })
  await expect(worktreeAdd({ ...prior, branch: nextBranch, savedPath: fresh.worktreePath, savedStart: commit }))
    .resolves.toEqual({ ...fresh, retained: true })
  await expect(worktreeAdd({ ...prior, branch: nextBranch, taskId: 'some-other-task', savedPath: fresh.worktreePath }))
    .rejects.toThrow('outside this task’s app-owned folder')
  const previousBundle = await createLendingBundle(repoPath, commit, 65536)
  const retryBundle = await createLendingBundle(fresh.worktreePath, commit, 65536)
  expect(retryBundle).toEqual(previousBundle)
})
