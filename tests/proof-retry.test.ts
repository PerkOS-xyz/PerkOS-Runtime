import { afterEach, expect, it, vi } from 'vitest'
import { checkJournal, runChecks } from '../src/main/core/proof'
import type { Log } from '../src/main/core/log'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../src/main/core/git'
import { runShell } from '../src/main/core/shell'
import { mergeReviewedTask } from '../src/main/core/reviewer-merge'
import { reviewExit } from '../src/shared/review-exits'
import type { Project, ReviewRecord, Task } from '../src/shared/contract'

vi.mock('../src/main/core/git', () => ({ git: vi.fn(), hostGithub: vi.fn() }))
vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn() }))
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>(), existsSync: vi.fn(() => false) }))
vi.mock('../src/main/core/worktree-setup', () => ({ runWorktreeSetup: vi.fn(async () => 'ready') }))
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks() })

function setup(output: string, changed = '', added = '') {
  vi.mocked(git).mockImplementation(async (_folder, args) => ({ code: 0, stderr: '', stdout:
    args[0] === 'branch' ? 'task' : args[0] === 'config' ? 'base' : args[0] === 'merge-base' ? 'ancestor' : args[0] === 'diff' ? changed : added }))
  vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output })
}
const run = (command = 'npx vitest run') => runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command }] })

it('retries untouched failures alone once, keeps their names and reports a pass', async () => {
  setup('FAIL tests/quiet.test.ts\nFAIL tests/other.test.ts\nTest Files 2 failed')
  vi.mocked(runShell).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
  const finished = vi.fn()
  const proof = await runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: finished })
  expect(proof[0]).toMatchObject({ status: 'passed', note: expect.stringContaining('Failed first, passed alone: tests/quiet.test.ts, tests/other.test.ts') })
  // The app attaches this callback's proof, including the original suite summary.
  expect(finished.mock.calls[0]?.[0]?.note).toMatch(/^Task's own test files: none changed\n/)
  expect(finished.mock.calls[0]?.[0]?.note).toContain('Test Files 2 failed')
  expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npx vitest run './tests/quiet.test.ts' './tests/other.test.ts'", env: { CI: '1' } }))
  expect(finished.mock.calls[0]?.[3]).toEqual({ own: [], untouched: ['tests/quiet.test.ts', 'tests/other.test.ts'] })
  expect(git).toHaveBeenCalledWith('/task', ['diff', '--no-renames', '--name-only', '-z', 'ancestor'])
})

it.each(['changed', 'added'])('keeps failures in %s task files failed and names them first', async kind => {
  setup('FAIL tests/own.test.ts > fails', kind === 'changed' ? 'tests/own.test.ts\0' : '', kind === 'added' ? 'tests/own.test.ts\0' : '')
  expect((await run())[0]).toMatchObject({ status: 'failed', note: expect.stringContaining('Task’s own failed files: tests/own.test.ts.\nUntouched failed files: none') })
  expect(runShell).toHaveBeenCalledTimes(1)
})

it('names both lists for a mixed failure without retrying', async () => {
  setup('FAIL tests/own.test.ts\nFAIL tests/quiet.test.ts', 'tests/own.test.ts\0')
  const write = vi.fn()
  const proof = await runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: checkJournal({ write } as unknown as Log, { taskId: 'task' }) })
  expect(proof[0]).toMatchObject({ status: 'failed', note: expect.stringContaining('Task’s own failed files: tests/own.test.ts.\nUntouched failed files: tests/quiet.test.ts') })
  expect(write).toHaveBeenCalledWith('info', 'check.finished', expect.objectContaining({ data: expect.objectContaining({ ownFailedFiles: ['tests/own.test.ts'], untouchedFailedFiles: ['tests/quiet.test.ts'] }) }))
  expect(runShell).toHaveBeenCalledTimes(1)
})

it('puts added test results before long suite output and preserves the suite summary after an untouched retry', async () => {
  setup('FAIL tests/quiet.test.ts\n' + 'long output '.repeat(400) + '\nTest Files 1 failed | 20 passed', '', 'tests/x.test.ts\0')
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/quiet.test.ts (2 tests)' })
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/x.test.ts (12 tests)\n' + 'noise\n'.repeat(30) })
  const proof = await run()
  expect(proof[0]?.note).toMatch(/^Task's own test files: tests\/x.test.ts \(12 passed\)\n/)
  expect(proof[0]?.note).toContain('Test Files 1 failed | 20 passed')
  expect(proof[0]?.note).toContain('Failed first, passed alone: tests/quiet.test.ts')
  expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npx vitest run './tests/x.test.ts'" }))
})

it.each([0, 1])('names a failing own test and preserves suite exit code %s', async code => {
  setup('✓ tests/x.test.ts (1 test)', 'tests/x.test.ts\0')
  vi.mocked(runShell).mockReset()
  vi.mocked(runShell).mockResolvedValueOnce({ code, signal: null, timedOut: false, output: '✓ tests/x.test.ts (1 test)' })
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: '❯ tests/x.test.ts (1 test | 1 failed)\nFAIL tests/x.test.ts > rejects invalid input' })
  expect((await run())[0]).toMatchObject({ status: code === 0 ? 'passed' : 'failed', note: expect.stringMatching(/^Task's own test files: tests\/x.test.ts \(1 failed: rejects invalid input\)/) })
})

it('preserves a passing suite when the runner excludes an own test file', async () => {
  setup('', 'e2e/b.spec.ts\0')
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell).mockReset()
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'Test Files 1 passed' })
    .mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'No test files found, exiting with code 1\ninclude: src/**/*.test.ts' })
  const finished = vi.fn()
  const proof = await runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: finished })
  expect(proof[0]).toMatchObject({ status: 'passed', note: "Task's own test files: e2e/b.spec.ts (not run by the test runner)\nTest Files 1 passed" })
  expect(finished.mock.calls[0]?.[0]).toEqual(proof[0])
  expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npx vitest run './e2e/b.spec.ts'" }))
})

it('names the absence of changed tests first', async () => {
  setup('Test Files 1 passed')
  expect((await run())[0]?.note).toMatch(/^Task's own test files: none changed\n/)
})

it.each(['changed', 'added'])('reports a passing %s test file before the capped suite output', async kind => {
  setup('', kind === 'changed' ? 'tests/x.test.ts\0' : '', kind === 'added' ? 'tests/x.test.ts\0' : '')
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell).mockReset()
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/x.test.ts (12 tests)\n' + 'noise\n'.repeat(30) + 'z'.repeat(2500) + '\nTest Files 20 passed' })
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/x.test.ts (12 tests)' })
  expect((await run())[0]).toMatchObject({ status: 'passed', note: expect.stringMatching(/^Task's own test files: tests\/x.test.ts \(12 passed\)\n/) })
  expect(runShell).toHaveBeenCalledTimes(2)
})

it('runs each own test file once and keeps its separate count', async () => {
  setup('Test Files 20 passed', 'tests/a.test.ts\0tests/b.test.tsx\0')
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/a.test.ts (12 tests)' })
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/b.test.tsx (4 tests)' })
  expect((await run())[0]?.note).toMatch(/^Task's own test files: tests\/a.test.ts \(12 passed\), tests\/b.test.tsx \(4 passed\)\n/)
  expect(runShell).toHaveBeenCalledTimes(3)
})

it('keeps commands that cannot accept filenames failed without retrying', async () => {
  setup('FAIL tests/quiet.test.ts')
  expect((await run('make test'))[0]?.status).toBe('failed')
  expect(runShell).toHaveBeenCalledTimes(1)
})

it('keeps a failed isolated retry failed and does not retry again', async () => {
  setup('FAIL tests/quiet.test.ts')
  vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'FAIL tests/quiet.test.ts' })
  expect((await run())[0]?.status).toBe('failed')
  expect(runShell).toHaveBeenCalledTimes(2)
})

it('does not retry a partial set of failure headings', async () => {
  setup('FAIL tests/quiet.test.ts\nTest Files 2 failed')
  expect((await run())[0]?.status).toBe('failed')
  expect(runShell).toHaveBeenCalledTimes(1)
})

it.each(['vitest run', 'node custom-tests.cjs'])('checks npm script support before forwarding filenames: %s', async script => {
  const folder = mkdtempSync(join(tmpdir(), 'proof-command-'))
  try {
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts: { test: script } }))
    setup('FAIL tests/quiet.test.ts')
    vi.mocked(runShell).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
    const proof = await runChecks({ folder, full: false, checks: [{ label: 'Tests', command: 'npm test' }] })
    expect(proof[0]?.status).toBe(script === 'vitest run' ? 'passed' : 'failed')
    expect(runShell).toHaveBeenCalledTimes(script === 'vitest run' ? 2 : 1)
    if (script === 'vitest run') expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npm test -- './tests/quiet.test.ts'" }))
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

it('uses the explicit base in a detached worktree for retries and proof', async () => {
  setup('FAIL tests/quiet.test.ts\nTest Files 1 failed', 'tests/own.test.ts\0')
  vi.mocked(existsSync).mockReturnValue(true)
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/quiet.test.ts (1 test)' })
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '✓ tests/own.test.ts (2 tests)' })
  const proof = await runChecks({ folder: '/detached', base: 'merge-base-sha', full: true, checks: [{ label: 'Tests', command: 'npx vitest run' }] })
  expect(proof[0]).toMatchObject({ status: 'passed', note: expect.stringContaining("Task's own test files: tests/own.test.ts (2 passed)") })
  expect(runShell).toHaveBeenNthCalledWith(2, expect.objectContaining({ command: "npx vitest run './tests/quiet.test.ts'" }))
  expect(vi.mocked(git).mock.calls.map(([, args]) => args)).toEqual([
    ['diff', '--no-renames', '--name-only', '-z', 'merge-base-sha'], ['ls-files', '--others', '--exclude-standard', '-z'],
    ['diff', '--no-renames', '--name-only', '-z', 'merge-base-sha'], ['ls-files', '--others', '--exclude-standard', '-z'],
  ])
})

function failingMerge(file: string) {
  const project = { access: 'full', review: 'reviewer' } as Project
  const task = { id: 'task', ownerNode: 'owner', agentId: 'builder', branch: 'task', pr: 'https://github.com/a/b/pull/1', pushRepo: 'a/b', reviewTree: 'tree' } as Task
  const review = { state: 'approved', finishedAt: 1, agentId: 'reviewer' } as ReviewRecord
  const stillApproved = vi.fn(() => review.state === 'approved')
  const github = vi.fn(async ([, route]: string[]) => route?.endsWith('/pulls/1')
    ? JSON.stringify({ number: 1, state: 'open', head: { ref: 'task', sha: 'head', repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } })
    : '{"default_branch":"main"}')
  vi.mocked(git).mockImplementation(async (_folder, args) => {
    let stdout = ''
    if (args[0] === 'rev-parse') stdout = args[1] === 'HEAD' ? 'head' : args[1] === 'head^{tree}' ? 'tree' : 'base'
    if (args[0] === 'merge-base') stdout = 'base'
    if (args[0] === 'show' && args[1] === 'base:perkos.json') stdout = '{"checks":[{"label":"Tests","command":"npx vitest run"}]}'
    if (args[0] === 'diff' && args.includes('--name-only')) stdout = 'tests/own.test.ts\0'
    return { code: 0, stderr: '', stdout }
  })
  vi.mocked(runShell).mockResolvedValue({ code: 1, signal: null, timedOut: false, output: `FAIL ${file}\nTest Files 1 failed` })
  return { project, task, review, stillApproved, github }
}

it('keeps an untouched-only merge failure approved and away from repair, with one delayed retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { project, task, review, stillApproved, github } = failingMerge('tests/quiet.test.ts')
  const notice = 'Merge checks failed in tests this task did not change: tests/quiet.test.ts'
  let waiting!: (value: string) => void
  const scheduled = new Promise<string>(resolve => { waiting = resolve })
  const merge = mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry: waiting })
  expect(await scheduled).toBe(`${notice}. Retrying in 10 minutes.`)
  expect(reviewExit(`${notice}. Retrying in 10 minutes.`).kind).toBe('none')
  expect(review.state).toBe('approved')
  expect(runShell).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(599_999)
  expect(runShell).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(await merge).toBe(notice)
  expect(reviewExit(notice).kind).toBe('none')
  expect(review.state).toBe('approved')
  expect(runShell).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)
})

it('routes a merge failure in a changed file to repair', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('tests/own.test.ts')
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry })
  expect(reviewExit(notice).kind).toBe('send back')
  expect(waitingToRetry).not.toHaveBeenCalled()
})

it.each(['No test files found', 'FAIL tests/quiet.test.ts\nTest Files 2 failed'])('keeps the existing merge failure route for incomplete attribution: %s', async output => {
  const { project, task, review, stillApproved, github } = failingMerge('tests/quiet.test.ts')
  vi.mocked(runShell).mockResolvedValue({ code: 1, signal: null, timedOut: false, output })
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry })
  expect(notice).toBe('Waiting for you: checks: Tests')
  expect(reviewExit(notice).kind).toBe('send back')
  expect(waitingToRetry).not.toHaveBeenCalled()
})
