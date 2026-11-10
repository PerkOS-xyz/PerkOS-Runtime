import { expect, it, vi } from 'vitest'
import { hostGithub } from '../src/main/core/git'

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
