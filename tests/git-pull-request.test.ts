import { execFile } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { githubPullRequestAccess, gitPullRequestAt } from '../src/main/core/git'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('../src/main/core/cli', () => ({ findCli: (name: string) => `/fake/${name}` }))

it.each([
  ['', 'GitHub CLI sign-in works.', 'The CLI reached GitHub over trusted HTTPS.'],
  ['tls: failed to verify certificate: x509: OSStatus -26276', 'I could not verify GitHub CLI sign-in.', 'The CLI failed to verify GitHub’s certificate.'],
  ['HTTP 401: Bad credentials', 'I could not verify GitHub CLI sign-in.', 'The CLI reached GitHub over trusted HTTPS.'],
])('checks GitHub sign-in and reports certificate access separately (%s)', async (error, signIn, certificate) => {
  vi.mocked(execFile).mockClear()
  vi.mocked(execFile).mockImplementation(((_binary: unknown, _args: unknown, _options: unknown, callback: Function) => {
    callback(error ? { code: 1 } : null, '', error)
  }) as typeof execFile)
  expect(await githubPullRequestAccess()).toEqual({ signIn, certificate })
  expect(execFile).toHaveBeenCalledWith('/fake/gh', ['auth', 'status', '--hostname', 'github.com'], expect.any(Object), expect.any(Function))
  expect(execFile).toHaveBeenCalledWith('/fake/gh', ['api', '--hostname', 'github.com', 'graphql', '-f', 'query={ viewer { login } }'], expect.any(Object), expect.any(Function))
})

it('reads the merge time and GitHub account when viewing a pull request', async () => {
  const mergedAt = '2026-11-16T12:00:00Z'
  const headRefOid = 'a'.repeat(40)
  const url = 'https://github.com/test/repo/pull/13'
  vi.mocked(execFile).mockImplementation(((_binary: unknown, _args: unknown, _options: unknown, callback: Function) => {
    callback(null, JSON.stringify({ number: 13, url, state: 'MERGED', title: 'Task', mergedAt, mergedBy: { login: 'octocat' }, headRefOid, baseRefName: 'main' }), '')
  }) as typeof execFile)
  expect(await gitPullRequestAt(process.cwd(), url)).toMatchObject({ url, state: 'MERGED', mergedAt, mergedBy: 'octocat', headRefOid, baseRefName: 'main' })
  expect(execFile).toHaveBeenCalledWith('/fake/gh', ['pr', 'view', url, '--json', 'number,url,state,title,mergedAt,mergedBy,headRefOid,baseRefName'], expect.any(Object), expect.any(Function))
})

it('retries a GitHub CLI process killed by its command timeout', async () => {
  const command = vi.mocked(execFile)
  command.mockClear()
  command.mockImplementation(((_binary: unknown, _args: unknown, _options: unknown, callback: Function) => {
    callback({ code: null, killed: true, signal: 'SIGTERM' }, '', '')
  }) as typeof execFile)
  expect(await gitPullRequestAt(process.cwd(), 'https://github.com/test/repo/pull/13')).toBeUndefined()
  expect(command).toHaveBeenCalledTimes(4)
}, 15_000)

it('journals only operation names for Git, including the config subprocess and a timeout', async () => {
  const { git } = await import('../src/main/core/git')
  const { journalPerformance, MINUTE_MS } = await import('../src/main/core/perf')
  vi.useFakeTimers()
  const write = vi.fn()
  const stop = journalPerformance({ write })
  try {
    vi.mocked(execFile).mockImplementation(((_binary: unknown, args: string[], _options: unknown, callback: Function) => {
      if (args.includes('config')) callback({ code: 1 }, '', '')
      else callback({ code: null, killed: true, signal: 'SIGTERM', message: 'private-folder private-path' }, '', '')
    }) as typeof execFile)
    await git('/private-folder', ['status', '--', 'private-path'])
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write.mock.calls).toEqual([
      ['warn', 'perf.slow', { projectId: undefined, taskCode: undefined, data: { op: 'git.status', durationMs: expect.any(Number), timeout: true } }],
      ['info', 'perf.counters', { data: {
        'git.config.lookup': expect.objectContaining({ count: 1, failures: 0 }),
        'git.status': expect.objectContaining({ count: 1, failures: 1, timeouts: 1 }),
      } }],
    ])
  } finally {
    stop()
    vi.useRealTimers()
  }
})
