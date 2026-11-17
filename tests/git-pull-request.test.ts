import { execFile } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { gitPullRequestAt } from '../src/main/core/git'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('../src/main/core/cli', () => ({ findCli: () => '/fake/gh' }))

it('reads the merge time and GitHub account when viewing a pull request', async () => {
  const mergedAt = '2026-11-16T12:00:00Z'
  const headRefOid = 'a'.repeat(40)
  const url = 'https://github.com/test/repo/pull/13'
  vi.mocked(execFile).mockImplementation(((_binary: unknown, _args: unknown, _options: unknown, callback: Function) => {
    callback(null, JSON.stringify({ number: 13, url, state: 'MERGED', title: 'Task', mergedAt, mergedBy: { login: 'octocat' }, headRefOid }), '')
  }) as typeof execFile)
  expect(await gitPullRequestAt(process.cwd(), url)).toMatchObject({ url, state: 'MERGED', mergedAt, mergedBy: 'octocat', headRefOid })
  expect(execFile).toHaveBeenCalledWith('/fake/gh', ['pr', 'view', url, '--json', 'number,url,state,title,mergedAt,mergedBy,headRefOid'], expect.any(Object), expect.any(Function))
})
