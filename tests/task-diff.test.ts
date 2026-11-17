import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/contract'
import { gitTaskDiff } from '../src/main/core/git'

const cli = vi.hoisted(() => ({ gh: '' }))
vi.mock('../src/main/core/cli', () => ({ findCli: (name: string) => name === 'gh' ? cli.gh : undefined }))
let repo: string
let task: Task
let head: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const github = (sha: string) => {
  writeFileSync(cli.gh, `#!/bin/sh\necho '${JSON.stringify({ state: 'MERGED', headRefOid: sha })}'\n`)
  chmodSync(cli.gh, 0o755)
}
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'task-diff-'))
  cli.gh = join(repo, 'gh-fixture')
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.com')
  writeFileSync(join(repo, 'file.txt'), 'base\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Base')
  git('config', 'branch.task.perkos-base', git('rev-parse', 'HEAD'))
  writeFileSync(join(repo, 'file.txt'), 'reviewed\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Reviewed')
  head = git('rev-parse', 'HEAD')
  task = { id: 'task', projectId: 'project', branch: 'task', worktree: join(repo, 'removed'), approvedHead: head,
    pr: 'https://github.com/test/repo/pull/1', reviews: [{ state: 'approved', tree: git('rev-parse', 'HEAD^{tree}') }] } as Task
  github(head)
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

it('shows reviewed and merged trees as the same after folder removal', async () => {
  const result = await gitTaskDiff(task, repo)
  expect(result.reviewedAndMerged).toBe('same')
  for (const name of ['What the reviewer saw', 'What was approved', 'What was merged']) {
    const version = result.versions.find(version => version.name === name)!
    expect(version.reason).toBeUndefined()
    expect(version.files[0]).toMatchObject({ path: 'file.txt' })
    expect(version.files[0]?.diff).toContain('+reviewed')
  }
  expect(result.versions.at(-1)?.reason).toBe('The task’s folder no longer exists.')
})

it('compares the reviewed tree directly with changed merged work', async () => {
  writeFileSync(join(repo, 'file.txt'), 'merged later\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Later change')
  github(git('rev-parse', 'HEAD'))
  const result = await gitTaskDiff(task, repo)
  expect(result.reviewedAndMerged).toBe('different')
  const comparison = result.versions.find(version => version.name === 'Compare reviewed with merged')!
  expect(comparison.comparedWith).toBe('What the reviewer saw')
  expect(comparison.files[0]?.diff).toContain('-reviewed')
  expect(comparison.files[0]?.diff).toContain('+merged later')
})

it('gives a missing commit its own reason and still offers other versions', async () => {
  task.approvedHead = 'f'.repeat(40)
  const result = await gitTaskDiff(task, repo)
  expect(result.versions.find(version => version.name === 'What was approved')?.reason).toContain('no longer available')
  expect(result.reviewedAndMerged).toBe('same')
})

it('distinguishes a task that never had a folder', async () => {
  delete task.worktree
  delete task.branch
  expect((await gitTaskDiff(task, repo)).versions.at(-1)?.reason).toBe('This task has no folder yet.')
})

it('keeps local versions available when GitHub cannot be reached', async () => {
  writeFileSync(cli.gh, '#!/bin/sh\necho "GitHub is offline" >&2\nexit 1\n')
  const result = await gitTaskDiff(task, repo)
  expect(result.versions.find(version => version.name === 'What was merged')?.reason).toContain('GitHub is offline')
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
})

it('recognizes a cleaned-up folder when the task no longer carries its path', async () => {
  delete task.worktree
  expect((await gitTaskDiff(task, repo)).versions.at(-1)?.reason).toBe('The task’s folder no longer exists.')
})

it('keeps the immutable starting commit when the base branch moves', async () => {
  git('config', 'branch.task.perkos-start', git('rev-parse', 'HEAD~1'))
  git('config', 'branch.task.perkos-base', 'HEAD')
  const result = await gitTaskDiff(task, repo)
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
})

it('offers the current folder including uncommitted and new files', async () => {
  task.worktree = repo
  writeFileSync(join(repo, 'file.txt'), 'current work\n')
  writeFileSync(join(repo, 'new.txt'), 'new work\n')
  const current = (await gitTaskDiff(task, repo)).versions.at(-1)!
  expect(current.reason).toBeUndefined()
  expect(current.files.find(file => file.path === 'file.txt')?.diff).toContain('+current work')
  expect(current.files.find(file => file.path === 'new.txt')?.diff).toContain('+new work')
})

it('gives a folder-less project the never-started sentence', async () => {
  const result = await gitTaskDiff({ id: 'new', projectId: 'plain', status: 'Done' } as Task)
  expect(result.versions.at(-1)?.reason).toBe('This task has no folder yet.')
})
