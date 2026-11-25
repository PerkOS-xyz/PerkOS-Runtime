import { expect, it, vi } from 'vitest'
import { affectedFiles, planAffectedTests } from '../src/main/core/affected-tests'

const file = 'tests/account-name.test.ts'
const modified = (path: string) => `:100644 100644 abcd ef01 M\0${path}\0`
const raw = modified(file)
const now = Date.parse('2026-11-24T12:00:00Z')
const scheduled = {
  head_sha: 'current', head_branch: 'main', event: 'schedule',
  status: 'completed', conclusion: 'success', created_at: '2026-11-24T07:00:00Z',
}
const plan = {
  mode: 'enforce', baseName: 'main', base: 'current', repo: 'owner/runtime',
  diff: async () => raw, now: () => now,
}
const response = (...runs: unknown[]) => JSON.stringify({ workflow_runs: runs })

it('requires every change to modify an existing regular test in the pilot', () => {
  expect(affectedFiles(raw + modified('tests/card-status.test.ts'))).toEqual([file, 'tests/card-status.test.ts'])
  for (const unclassified of ['docs/example.md', 'package-lock.json', 'vitest.config.ts', 'scripts/check.ts', 'tests/unknown.test.ts', 'src/shared/review.ts']) {
    expect(affectedFiles(modified(unclassified))).toBeUndefined()
    expect(affectedFiles(raw + modified(unclassified))).toBeUndefined()
  }
  for (const invalid of ['', raw.slice(0, -1), raw.replace(' M', ' D'), raw.replace(' M', ' A'), raw.replace('100644 100644', '100644 120000')]) {
    expect(affectedFiles(invalid)).toBeUndefined()
  }
})

it('plans a shadow sample without relying on GitHub', async () => {
  const github = vi.fn()
  expect(await planAffectedTests({ ...plan, mode: 'shadow', github })).toEqual({ mode: 'shadow', files: [file] })
  expect(await planAffectedTests({ ...plan, mode: undefined, github })).toBeUndefined()
  expect(github).not.toHaveBeenCalled()
})

it('requires a completed, recent scheduled success on the exact main base', async () => {
  const github = vi.fn().mockResolvedValue(response(scheduled))
  expect(await planAffectedTests({ ...plan, github })).toEqual({ mode: 'enforce', files: [file] })
  expect(github).toHaveBeenCalledWith(['api', 'repos/owner/runtime/actions/workflows/main-full-checks.yml/runs?branch=main&event=schedule&per_page=1'])
  expect(await planAffectedTests({ ...plan, baseName: 'release', github })).toBeUndefined()
})

it.each([
  { conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress' },
  { head_sha: 'previous' }, { head_branch: 'fork' }, { event: 'workflow_dispatch' },
  { created_at: '2026-11-24T04:00:00Z' }, { created_at: '2026-11-24T13:00:00Z' }, { created_at: '' },
])('falls back for an unusable latest run %o even when the previous run passed', async patch => {
  const github = async () => response({ ...scheduled, ...patch }, scheduled)
  expect(await planAffectedTests({ ...plan, github })).toBeUndefined()
})

it('falls back when either input cannot be read', async () => {
  const unavailable = async () => { throw new Error('unavailable') }
  expect(await planAffectedTests({ ...plan, github: unavailable })).toBeUndefined()
  expect(await planAffectedTests({ ...plan, github: async () => response() })).toBeUndefined()
  expect(await planAffectedTests({ ...plan, github: async () => '{' })).toBeUndefined()
  expect(await planAffectedTests({ ...plan, diff: unavailable, github: async () => response(scheduled) })).toBeUndefined()
})
