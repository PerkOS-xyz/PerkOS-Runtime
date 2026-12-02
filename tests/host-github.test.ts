import { expect, it, vi } from 'vitest'
import { GithubRateLimitError, hostGithub } from '../src/main/core/git'

it.each(['HTTP 401: Bad credentials', 'You are not logged into any GitHub hosts. Run gh auth login.', 'HTTP 409: Pull request has conflicts'])('returns %s without a retry', async stderr => {
  const runner = vi.fn(async () => ({ code: 1, stdout: '', stderr: `${stderr}\nThe initial connection timed out.` }))
  await expect(hostGithub(['api', 'repos/a/b/pulls/1'], runner)).rejects.toThrow(stderr)
  expect(runner).toHaveBeenCalledOnce()
})

it.each([
  ['api', 'repos/a/b/issues'],
  ['api', '--method', 'DELETE', 'repos/a/b'],
  ['api', '--method', 'PUT', 'repos/a/b/pulls/1/merge', '-f', 'merge_method=squash', '-f', 'sha=' + 'a'.repeat(40)],
  ['api', '--method', 'PUT', 'repos/a/b/pulls/1/merge', '-f', 'merge_method=rebase', '-f', 'sha=' + 'a'.repeat(40)],
])('refuses unsupported host GitHub arguments %j before invoking the runner', async (...args) => {
  const runner = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }))
  await expect(hostGithub(args, runner)).rejects.toThrow('Unsupported host GitHub operation')
  expect(runner).not.toHaveBeenCalled()
})
it('allows a pinned merge commit through the injected runner', async () => {
  const args = ['api', '--method', 'PUT', 'repos/a/b/pulls/1/merge', '-f', 'merge_method=merge', '-f', 'sha=' + 'a'.repeat(40)]
  const runner = vi.fn(async () => ({ code: 0, stdout: '{"merged":true}', stderr: '' }))
  expect(await hostGithub(args, runner)).toBe('{"merged":true}')
  expect(runner).toHaveBeenCalledWith(args)
})

it('leaves an ordinary 403 permanent when primary quota remains', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 60
  const runner = async () => ({ code: 1, stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    stdout: `HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 42\r\nX-RateLimit-Reset: ${reset}\r\n\r\n{}` })
  const error = await hostGithub(['api', 'repos/a/b/pulls/1'], runner).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(GithubRateLimitError)
  expect(error.message).toContain('Resource not accessible by integration (HTTP 403)')
})

it('returns the JSON body after gh includes the response headers', async () => {
  const runner = async () => ({ code: 0, stdout: 'HTTP/2.0 200 OK\r\nX-RateLimit-Remaining: 42\r\n\r\n{}', stderr: '' })
  expect(await hostGithub(['api', 'repos/a/b/pulls/1'], runner)).toBe('{}')
})

const sha = 'a'.repeat(40)
it.each([
  `repos/a/b/pulls/83/files?per_page=100`,
  `repos/a/b/commits/${sha}/check-runs?per_page=100`,
  `repos/a/b/commits/${sha}/status`,
  `repos/a/b/commits/${'F'.repeat(64)}/status`,
])('allows the merger read %s through the real allowlist', async route => {
  const args = ['api', route]
  const runner = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }))
  expect(await hostGithub(args, runner)).toBe('{}')
  expect(runner).toHaveBeenCalledWith(args)
})
it.each([
  ['api', 'repos/a/b/pulls/83/files?per_page=99'],
  ['api', `repos/a/b/commits/${sha}/check-runs?per_page=100&page=2`],
  ['api', `repos/a/b/commits/${sha}/status?per_page=100`],
  ['api', 'repos/a/b/pulls/0/files?per_page=100'],
  ['api', `repos/a/b/commits/${'a'.repeat(39)}/status`],
  ['api', `repos/a/b/commits/${'a'.repeat(65)}/check-runs?per_page=100`],
  ['api', `repos/a/b/commits/${'z'.repeat(40)}/status`],
  ...['repos/a/b/pulls/83/files?per_page=100', `repos/a/b/commits/${sha}/check-runs?per_page=100`, `repos/a/b/commits/${sha}/status`].map(route => ['api', '--method', 'POST', route]),
])('refuses near-miss merger arguments %j', async (...args) => {
  const runner = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }))
  await expect(hostGithub(args, runner)).rejects.toThrow('Unsupported host GitHub operation')
  expect(runner).not.toHaveBeenCalled()
})
