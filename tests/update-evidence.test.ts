import { expect, it, vi } from 'vitest'
import { scheduledMainChecks } from '../src/main/core/update-evidence'

const before = 'a'.repeat(40)
const release = { repository: 'perkos-xyz/perkos-runtime', commit: 'b'.repeat(40) }
const metadata = {
  event: 'schedule', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: release.commit,
  repository: { full_name: 'PerkOS-xyz/PerkOS-Runtime' },
  head_repository: { full_name: 'PerkOS-xyz/PerkOS-Runtime' },
  path: '.github/workflows/main-full-checks.yml',
}

it.each([
  ['official', 'src/renderer/src/App.tsx\0', {}, true],
  ['different commit', 'src/renderer/src/App.tsx\0', { head_sha: 'c'.repeat(40) }, false],
  ['failed checks', 'src/renderer/src/App.tsx\0', { conclusion: 'failure' }, false],
  ['wrong repo', 'src/renderer/src/App.tsx\0', { head_repository: { full_name: 'Other/Runtime' } }, false],
  ['protected file', 'src/main/api.ts\0', {}, false],
] as const)('accepts only a full check for the exact release (%s)', async (_label, changed, patch, allowed) => {
  const git = vi.fn(async ([command]: string[]) => command === 'diff' ? changed : 'd'.repeat(40))
  const github = vi.fn(async () => JSON.stringify({ workflow_runs: [{ ...metadata, ...patch }] }))
  const verify = scheduledMainChecks(git, github)
  expect(await verify(before, release)).toBe(allowed)
  expect(await verify(before, release)).toBe(allowed)
  expect(github).toHaveBeenCalledTimes(changed === 'src/main/api.ts\0' ? 0 : 1)
})
