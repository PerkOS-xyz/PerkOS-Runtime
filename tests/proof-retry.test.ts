import { afterEach, expect, it, vi } from 'vitest'
import { checkJournal, runChecks } from '../src/main/core/proof'
import type { Log } from '../src/main/core/log'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../src/main/core/git'
import { runShell } from '../src/main/core/shell'
import { mergeReviewedTask } from '../src/main/core/reviewer-merge'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'
import { mergeAgainAfter, reviewExit, UNTOUCHED_FAILURES_STOP } from '../src/shared/review-exits'
import type { Project, ReviewRecord, Task } from '../src/shared/contract'

vi.mock('../src/main/core/git', async importOriginal => {
  const { GithubRateLimitError, githubRateLimitRetryAt, guardGithubDispatch } = await importOriginal<typeof import('../src/main/core/git')>()
  const git = vi.fn()
  return { git, gitFresh: git, hostGithub: vi.fn(), GithubRateLimitError, githubRateLimitRetryAt, guardGithubDispatch }
})
vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn() }))
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>(), existsSync: vi.fn(() => false) }))
vi.mock('../src/main/core/worktree-setup', () => ({ runWorktreeSetup: vi.fn(async () => 'ready') }))
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); vi.unstubAllEnvs() })

function setup(output: string, changed = '', added = '') {
  vi.mocked(git).mockImplementation(async (_folder, args) => ({ code: 0, stderr: '', stdout:
    args[0] === 'branch' ? 'task' : args[0] === 'config' ? 'base' : args[0] === 'merge-base' ? 'ancestor' : args[0] === 'diff' ? changed : added }))
  vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output })
}
const run = (command = 'npx vitest run') => runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command }] })

it('retries untouched failures alone once and keeps the failed suite and passing retry', async () => {
  setup('FAIL tests/quiet.test.ts\nFAIL tests/other.test.ts\nTest Files 2 failed')
  vi.mocked(runShell).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
  const finished = vi.fn()
  const proof = await runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: finished })
  expect(proof[0]).toMatchObject({ status: 'failed' })
  expect(proof[1]).toMatchObject({ label: 'Tests passed alone', status: 'passed', note: 'tests/quiet.test.ts, tests/other.test.ts' })
  // The app attaches this callback's proof, including the original suite summary.
  expect(finished.mock.calls[0]?.[0]?.note).toMatch(/^Task's own test files: none changed\n/)
  expect(finished.mock.calls[0]?.[0]?.note).toContain('Test Files 2 failed')
  expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npx vitest run './tests/quiet.test.ts' './tests/other.test.ts'", env: { CI: '1' } }))
  expect(finished.mock.calls[0]?.[3]).toEqual({ own: [], untouched: ['tests/quiet.test.ts', 'tests/other.test.ts'] })
  expect(git).toHaveBeenCalledWith('/task', ['diff', '--no-renames', '--name-only', '-z', 'ancestor'])
})

it.each(['untouched', 'own'])('passes the worker budget to the test suite and its %s-file retry', async kind => {
  vi.stubEnv('PERKOS_TEST_MAX_WORKERS', undefined)
  setup('FAIL tests/quiet.test.ts\nTest Files 1 failed', kind === 'own' ? 'tests/quiet.test.ts\0' : '')
  vi.mocked(existsSync).mockReturnValue(kind === 'own')
  vi.mocked(runShell).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
  await runChecks({ folder: '/task', full: false, workers: 2, checks: [{ label: 'Tests', command: 'npx vitest run' }] })
  for (const call of [1, 2]) {
    expect(runShell).toHaveBeenNthCalledWith(call, expect.objectContaining({
      command: expect.stringContaining('--maxWorkers=2'),
      env: { CI: '1', PERKOS_TEST_MAX_WORKERS: '2' },
    }))
  }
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
  expect(proof[0]).toMatchObject({ status: 'failed', ownFailedFiles: ['tests/own.test.ts'], untouchedFailedFiles: ['tests/quiet.test.ts'], note: expect.stringContaining('Task’s own failed files: tests/own.test.ts.\nUntouched failed files: tests/quiet.test.ts') })
  expect(write).toHaveBeenCalledWith('info', 'check.finished', expect.objectContaining({ data: expect.objectContaining({ ownFailedFiles: ['tests/own.test.ts'], untouchedFailedFiles: ['tests/quiet.test.ts'] }) }))
  expect(runShell).toHaveBeenCalledTimes(1)
})

it.each([
  'Error: Cannot find package \'@perkos/shared-types\' imported from tests/quiet.test.ts',
  'Error: Failed to resolve import "@perkos/shared-types" from "tests/quiet.test.ts". Does the file exist?',
  'Error: Failed to resolve entry for package "@perkos/shared-types". The package may have incorrect main/module/exports specified in its package.json.',
  'Error: Failed to load url @perkos/shared-types. Does the file exist?',
])('reports a suite that could not load as setup even when its diagnostic scrolls out: %s', async error => {
  setup('')
  vi.mocked(runShell).mockReset().mockImplementation(streamed([
    ' ❯ tests/quiet.test.ts (0 test)',
    ' ✓ tests/passing.test.ts (1 test)',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
    '\x1b[31m FAIL \x1b[0m tests/quiet.test.ts [ tests/quiet.test.ts ]',
    error,
    ' ❯ resolveId node_modules/vite/dist/node/chunks/config.js:10:12',
    'additional output\n'.repeat(60),
  ].join('\n')))
  const onFinished = vi.fn()
  const [proof] = await runChecks({ folder: '/task', full: true, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished })
  expect(proof).toMatchObject({ status: 'failed', note: expect.stringContaining('Check setup failed. ' + error) })
  expect(proof).not.toHaveProperty('untouchedFailedFiles')
  expect(onFinished.mock.calls[0]?.[6]).toMatchObject({ setupError: error })
  expect(runShell).toHaveBeenCalledTimes(1)
})

it('keeps a missing-module exception from a named test in the normal failure path', async () => {
  setup('FAIL tests/own.test.ts > checks an import\nError: Cannot find package \'expected-missing\'\nTest Files 1 failed', 'tests/own.test.ts\0')
  expect((await run())[0]).toMatchObject({ status: 'failed', ownFailedFiles: ['tests/own.test.ts'] })
})

it.each([
  {
    output: ['FAIL tests/scan.test.ts > finds a violation', 'AssertionError: src/main/core/x.ts:12: missing reason'],
    own: ['tests/scan.test.ts'],
    untouched: [],
  },
  {
    output: ['FAIL tests/scan.test.ts > finds a violation', 'AssertionError: src/main/core/y.ts:12: missing reason'],
    own: [],
    untouched: ['tests/scan.test.ts'],
  },
  {
    output: ['FAIL tests/scan.test.ts', 'FAIL tests/other.test.ts', '  "src/main/core/x.ts:12: missing reason",'],
    own: ['tests/other.test.ts'],
    untouched: ['tests/scan.test.ts'],
  },
])('attributes diagnostic paths to their failure heading ($own / $untouched)', async ({ output, own, untouched }) => {
  setup(output.join('\n'), 'src/main/core/x.ts\0')
  const [proof] = await runChecks({
    folder: '/task', full: false, retryUntouchedInPlace: false, checks: [{ label: 'Tests', command: 'npx vitest run' }],
  })
  expect(proof).toMatchObject({ status: 'failed', ownFailedFiles: own, untouchedFailedFiles: untouched })
})

it('keeps at most 50 diagnostic paths per file when replaying truncated output', async () => {
  setup('', 'src/main/core/x.ts\0')
  vi.mocked(runShell).mockReset().mockImplementation(streamed([
    'FAIL tests/scan.test.ts',
    ...Array.from({ length: 50 }, (_, i) => `src/main/core/file${i}.ts:12`),
    'src/main/core/x.ts:12',
    'FAIL tests/other.test.ts',
    'src/main/core/y.ts:12',
  ].join('\n')))
  const [proof] = await runChecks({
    folder: '/task', full: false, retryUntouchedInPlace: false, checks: [{ label: 'Tests', command: 'npx vitest run' }],
  })
  expect(proof).toMatchObject({ ownFailedFiles: [], untouchedFailedFiles: ['tests/scan.test.ts', 'tests/other.test.ts'] })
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
  expect(proof[1]).toMatchObject({ label: 'Tests passed alone', status: 'passed', note: 'tests/quiet.test.ts' })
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
    expect(proof.map(line => line.status)).toEqual(script === 'vitest run' ? ['failed', 'passed'] : ['failed'])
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
  expect(proof[0]).toMatchObject({ status: 'failed', note: expect.stringContaining("Task's own test files: tests/own.test.ts (2 passed)") })
  expect(proof[1]).toMatchObject({ label: 'Tests passed alone', status: 'passed', note: 'tests/quiet.test.ts' })
  expect(runShell).toHaveBeenNthCalledWith(2, expect.objectContaining({ command: "npx vitest run './tests/quiet.test.ts'" }))
  expect(vi.mocked(git).mock.calls.map(([, args]) => args)).toEqual([
    ['diff', '--no-renames', '--name-only', '-z', 'merge-base-sha'], ['ls-files', '--others', '--exclude-standard', '-z'],
    ['diff', '--no-renames', '--name-only', '-z', 'merge-base-sha'], ['ls-files', '--others', '--exclude-standard', '-z'],
  ])
})

function failingMerge(file: string, changed = 'tests/own.test.ts\0', label = 'Tests', additionalChecks: { label: string; command: string }[] = []) {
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
    if (args[0] === 'write-tree') stdout = 'merged-tree'
    if (args[0] === 'merge-base') stdout = 'base'
    if (args[0] === 'show' && args[1] === 'base:perkos.json') stdout = JSON.stringify({ checks: [{ label, command: label === "Tests" ? "npx vitest run" : "npm run typecheck" }, ...additionalChecks] })
    if (args[0] === 'diff' && args.includes('--name-only')) stdout = changed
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
  const write = vi.fn()
  const filesRetried = vi.fn()
  const merge = mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry: waiting, filesRetried, checkTurn: { code: 'T', log: { write } as never } })
  expect(await scheduled).toBe(`${notice}. Retrying in 10 minutes.`)
  expect(reviewExit(`${notice}. Retrying in 10 minutes.`).kind).toBe('none')
  expect(review.state).toBe('approved')
  expect(runShell).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(599_999)
  expect(runShell).toHaveBeenCalledTimes(1)
  vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'FAIL tests/quiet.test.ts\nTest Files 1 failed' })
    .mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
  await vi.advanceTimersByTimeAsync(1)
  const blocked = await merge
  expect(blocked).toBe(`${UNTOUCHED_FAILURES_STOP} tests/quiet.test.ts`)
  expect(reviewExit(notice).kind).toBe('none')
  expect(mergeAgainAfter(blocked, 0)).toBeUndefined()
  expect(review.state).toBe('approved')
  expect(runShell).toHaveBeenCalledTimes(4)
  expect(filesRetried).toHaveBeenCalledWith(['tests/quiet.test.ts'], true)
  expect(write).toHaveBeenCalledWith('info', 'check.finished', expect.objectContaining({
    data: expect.objectContaining({ status: 'failed', diagnosticMs: expect.any(Number), diagnosticStatus: 'passed' }),
  }))
  expect(write).toHaveBeenCalledWith('info', 'check.finished', expect.objectContaining({
    taskId: task.id,
    data: expect.objectContaining({ kind: 'merge', tree: 'merged-tree', durationMs: expect.any(Number), untouchedFailedFiles: ['tests/quiet.test.ts'] }),
  }))
  expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('keeps an unhandled error separate from failed files (failed file: %s)', async failedFile => {
  const { project, task, review, stillApproved, github } = failingMerge('tests/own.test.ts')
  const output = [
    ...(failedFile ? ['FAIL tests/own.test.ts > fails', 'Test Files 1 failed | 254 passed'] : ['Test Files 254 passed']),
    'Vitest caught 1 unhandled error during the test run.',
    'Error: cannot get required service "runtimes" in inactive context',
    'This error originated in "tests/router-status.test.ts" test file.',
  ].join('\n')
  vi.mocked(runShell).mockReset()
  vi.mocked(runShell).mockImplementationOnce(streamed(output)).mockResolvedValue({
    code: failedFile ? 1 : 0, signal: null, timedOut: false, output: failedFile ? output : 'Test Files 254 passed',
  })
  const readGithub = github.getMockImplementation()!
  github.mockImplementation(args => args.includes('PUT') ? Promise.resolve('{"merged":true}')
    : args[1]?.includes('/git/ref/heads/') ? Promise.resolve('{"object":{"sha":"base"}}') : readGithub(args))
  const failedOutsideTest = vi.fn()
  const failed = vi.fn()
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined,
    { failed, failedOutsideTest, waitingToRetry })
  expect(runShell).toHaveBeenCalledTimes(2)
  expect(failedOutsideTest).not.toHaveBeenCalled()
  if (failedFile) {
    expect(reviewExit(notice).kind).toBe('send back')
    expect(failed).toHaveBeenCalledWith([expect.objectContaining({ files: { own: ['tests/own.test.ts'], untouched: [] } })])
    expect(waitingToRetry).not.toHaveBeenCalled()
  } else {
    expect(notice).toMatch(/^Merged by/)
    expect(failed).not.toHaveBeenCalled()
    expect(waitingToRetry).toHaveBeenCalledWith(expect.stringContaining('Checks failed outside any test:'))
  }
})

it('routes a merge failure in a changed file to repair', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('tests/own.test.ts')
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry })
  expect(reviewExit(notice).kind).toBe('send back')
  expect(runShell).toHaveBeenCalledTimes(2)
  expect(waitingToRetry).not.toHaveBeenCalled()
  expect(vi.mocked(git).mock.calls.some(([, args]) => args[1] === 'add' && args[3]?.includes('perkos-merge-base-'))).toBe(false)
})

it.each([true, false])('checks Typecheck on the base and cleans up both worktrees (base fails: %s)', async baseFails => {
  const error = "error TS2688: Cannot find type definition file for 'node'."
  const { project, task, review, stillApproved, github } = failingMerge('unused', 'src/own.ts\0', 'Typecheck')
  const failedWithout = vi.fn()
  const failed = vi.fn()
  vi.mocked(runShell).mockImplementation(async ({ cwd }) => ({
    code: baseFails || !cwd.includes('perkos-merge-base-') ? 1 : 0, signal: null, timedOut: false,
    output: '> tsc --noEmit\n' + error,
  }))
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { failed, failedWithout })
  expect(notice).toBe(baseFails ? `Checks fail without this change: Typecheck: ${error}` : 'Waiting for you: checks: Typecheck')
  expect(failed).toHaveBeenCalledWith([expect.objectContaining({ output: expect.stringContaining(error) })])
  if (baseFails) expect(failedWithout).toHaveBeenCalledExactlyOnceWith({ checks: ['Typecheck'], firstError: error, base: 'base', key: expect.any(String) })
  else expect(failedWithout).not.toHaveBeenCalled()
  const added = vi.mocked(git).mock.calls.map(([, args]) => args).filter(args => args[0] === 'worktree' && args[1] === 'add')
  expect(added).toHaveLength(baseFails ? 2 : 3)
  expect(added[1]).toEqual(['worktree', 'add', '--detach', expect.stringContaining('perkos-merge-base-'), 'base'])
  expect(runShell).toHaveBeenCalledTimes(baseFails ? 2 : 3)
  expect(runShell).toHaveBeenNthCalledWith(2, expect.objectContaining({ cwd: added[1]![3], command: 'npm run typecheck' }))
  for (const args of added) expect(git).toHaveBeenCalledWith('/task', ['worktree', 'remove', '--force', args[3]])
})

it('only reruns failed checks on the base and runs setup in both worktrees', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', '', 'Typecheck', [{ label: 'Lint', command: 'npm run lint' }])
  vi.mocked(runShell).mockImplementation(async ({ command }) => ({
    code: command === 'npm run lint' ? 0 : 1, signal: null, timedOut: false, output: 'error TS2688: Cannot find types',
  }))
  const failedWithout = vi.fn()
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { failedWithout }))
    .toBe('Checks fail without this change: Typecheck: error TS2688: Cannot find types')
  expect(failedWithout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ checks: ['Typecheck'] }))
  expect(vi.mocked(runShell).mock.calls.map(([options]) => options.command)).toEqual(['npm run typecheck', 'npm run lint', 'npm run typecheck'])
  expect(vi.mocked(runWorktreeSetup).mock.calls.map(([options]) => options.worktreePath))
    .toEqual([vi.mocked(runShell).mock.calls[0]![0].cwd, vi.mocked(runShell).mock.calls[2]![0].cwd])
})

it('removes both worktrees after the base comparison is interrupted', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', '', 'Typecheck')
  const controller = new AbortController()
  vi.mocked(runShell).mockImplementation(async ({ cwd }) => {
    if (cwd.includes('perkos-merge-base-')) controller.abort()
    return { code: 1, signal: null, timedOut: false, output: 'error TS2688' }
  })
  const failedWithout = vi.fn()
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { checkTurn: { code: 'task', signal: controller.signal }, failedWithout }))
    .toBe('Merge stopped by the person.')
  expect(failedWithout).not.toHaveBeenCalled()
  const added = vi.mocked(git).mock.calls.map(([, args]) => args).filter(args => args[0] === 'worktree' && args[1] === 'add')
  expect(added).toHaveLength(2)
  for (const args of added) expect(git).toHaveBeenCalledWith('/task', ['worktree', 'remove', '--force', args[3]])
})

it('retains the first diagnostic when it scrolls out of the base check output', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', '', 'Typecheck')
  const error = 'error TS2688: ' + 'Missing type definition. '.repeat(8)
  vi.mocked(runShell).mockImplementation(streamed(`> tsc --noEmit\n${error}\n${'more output\n'.repeat(100)}`))
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved))
    .toBe(`Checks fail without this change: Typecheck: ${error.slice(0, 160)}`)
})

it.each([true, false])('uses the failing Vitest line with streamed output %s', async stream => {
  const { project, task, review, stillApproved, github } = failingMerge('unused')
  const failure = '× tests/session.test.ts > marks the session closed 2ms'
  // Vitest 4 verbose reporter output, with the fixture path shortened.
  const output = [
    ' ✓ tests/session.test.ts > ends the session when the question cannot be shown 1ms',
    ' \x1b[32m✓\x1b[39m tests/session.test.ts > handles an error 0ms',
    ` ${failure}`,
    '   → expected false to be true // Object.is equality',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    ' FAIL  tests/session.test.ts > marks the session closed',
    'AssertionError: expected false to be true // Object.is equality',
  ].join('\n')
  vi.mocked(runShell)
    .mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'No test files found' })
  if (stream) vi.mocked(runShell).mockImplementation(streamed(output))
  else vi.mocked(runShell).mockResolvedValue({ code: 1, signal: null, timedOut: false, output })
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved))
    .toBe(`Checks fail without this change: Tests: ${failure}`)
})

it('excludes passing test lines even when the check exits without a diagnostic', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused')
  vi.mocked(runShell).mockImplementation(streamed([
    ' ✓ tests/session.test.ts > ends the session when the question cannot be shown 1ms',
    'handles an error passed',
    '      Tests  2 passed (2)',
  ].join('\n')))
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved))
    .toBe('Checks fail without this change: Tests: No check output')
})

it('uses an assertion ahead of Vitest summaries when the failure heading is missing', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused')
  const assertion = 'AssertionError: expected false to be true // Object.is equality'
  vi.mocked(runShell).mockImplementation(streamed([
    ' ✓ tests/error.test.ts (1 test) 1ms',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    assertion,
    '      Tests  1 failed | 2 passed (3)',
  ].join('\n')))
  expect(await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved))
    .toBe(`Checks fail without this change: Tests: ${assertion}`)
})

it('shares a cause key across tasks, line numbers and commit IDs', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', '', 'Typecheck')
  const failedWithout = vi.fn()
  for (const [id, line, commit] of [['one', '12', 'abcdef123'], ['two', '93', 'aabbcc456']]) {
    vi.mocked(runShell).mockResolvedValue({ code: 1, signal: null, timedOut: false, output: `src/main.ts(${line},1): error TS2688: Cannot find types at ${commit}` })
    await mergeReviewedTask('/task', project, { ...task, id: id! }, review, 'owner', github, stillApproved, undefined, { failedWithout })
  }
  expect(failedWithout).toHaveBeenCalledTimes(2)
  expect(failedWithout.mock.calls[0]?.[0].key).toBe(failedWithout.mock.calls[1]?.[0].key)
})

it.each(['No test files found', 'FAIL tests/quiet.test.ts\nTest Files 2 failed'])('compares incomplete attribution against the base: %s', async output => {
  const { project, task, review, stillApproved, github } = failingMerge('tests/quiet.test.ts')
  vi.mocked(runShell).mockResolvedValue({ code: 1, signal: null, timedOut: false, output })
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry })
  expect(notice).toMatch(/^Checks fail without this change: Tests: /)
  expect(reviewExit(notice).kind).toBe('none')
  expect(waitingToRetry).not.toHaveBeenCalled()
})

/** Print every line to `onLine` and keep only the last 50, as runShell does. */
function streamed(output: string) {
  return async (options: Parameters<typeof runShell>[0]) => {
    const lines = output.split('\n')
    for (const line of lines) options.onLine?.(line)
    return { code: 1, signal: null, timedOut: false, output: lines.slice(-50).join('\n') }
  }
}

const slow = Array.from({ length: 9 }, (_, i) => `tests/slow${i + 1}.test.ts`)
/** Vitest's output for 18 five-second timeouts in 9 files, as it prints it. */
const timeouts = [
  ...slow.flatMap(file => [` ❯ ${file} (2 tests | 2 failed) 10012ms`, '     × slow > waits once 5004ms', '     × slow > waits twice 5003ms']),
  '⎯⎯⎯⎯⎯⎯ Failed Tests 18 ⎯⎯⎯⎯⎯⎯⎯',
  ...slow.flatMap(file => ['once', 'twice'].flatMap(name => [
    '', ` FAIL  ${file} > slow > waits ${name}`, 'Error: Test timed out in 5000ms.',
    'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
    ` ❯ ${file}:2:3`, "      1| describe('slow', () => {", `      2|   it('waits ${name}', async () => {`, '       |   ^', '      3| })', '', '⎯⎯⎯⎯⎯⎯⎯⎯[1/18]⎯',
  ])),
  '', ' Test Files  9 failed | 40 passed (49)', '      Tests  18 failed | 40 passed (58)',
].join('\n')

it('keeps many untouched timeouts away from the builder when their headings scroll out of the kept output', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', 'src/own.ts\0')
  vi.mocked(runShell).mockImplementation(streamed(timeouts))
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry, pause: async () => {} })
  expect((await vi.mocked(runShell).mock.results[0]!.value).output).not.toContain('tests/slow1.test.ts')
  expect(notice).toBe(`${UNTOUCHED_FAILURES_STOP} ${slow.join(', ')}`)
  expect(reviewExit(notice).kind).toBe('person')
  expect(waitingToRetry).toHaveBeenCalledExactlyOnceWith(`Merge checks failed in tests this task did not change: ${slow.join(', ')}. Retrying in 10 minutes.`)
  expect(review.state).toBe('approved')
  expect(runShell).toHaveBeenCalledTimes(4)
  expect(runShell).toHaveBeenNthCalledWith(2, expect.objectContaining({ command: expect.stringMatching(/^npx vitest run(?: --maxWorkers=\d+)?$/) }))
  expect(runShell).toHaveBeenNthCalledWith(3, expect.objectContaining({ timeoutMs: 60_000, command: expect.stringContaining(slow.map(file => `'./${file}'`).join(' ')) }))
})

/** Vitest's output for one failure thrown from a source file, with a stack frame there and in node_modules. */
const thrown = [
  ' ❯ tests/board.test.ts (1 test | 1 failed) 4ms', '   × reads the board 3ms', '', '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯', '',
  ' FAIL  tests/board.test.ts > reads the board', 'Error: board broke', ' ❯ board src/lib.ts:2:20',
  '      1| export function board(n: number): number {', '       |                    ^',
  ' ❯ tests/board.test.ts:2:38', ' ❯ node_modules/@vitest/runner/dist/index.js:145:11', '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯', '', ' Test Files  1 failed | 1 passed (2)', '      Tests  1 failed | 1 passed (2)',
].join('\n')

it('reads stack frames as source files, never as failed test files', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', 'src/own.ts\0')
  vi.mocked(runShell).mockImplementation(streamed(thrown))
  const waitingToRetry = vi.fn()
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry, pause: async () => {} })
  expect(notice).toBe(`${UNTOUCHED_FAILURES_STOP} tests/board.test.ts`)
  expect(reviewExit(notice).kind).toBe('person')
  expect(waitingToRetry).toHaveBeenCalledOnce()
})

it('sends a failure back when a stack frame points into a file the task changed', async () => {
  const { project, task, review, stillApproved, github } = failingMerge('unused', 'src/lib.ts\0')
  vi.mocked(runShell).mockImplementation(streamed(thrown))
  const waitingToRetry = vi.fn()
  const finished = vi.fn()
  await runChecks({ folder: '/merge', base: 'base', full: true, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: finished })
  expect(finished.mock.calls[0]?.[3]).toEqual({ own: ['src/lib.ts'], untouched: ['tests/board.test.ts'] })
  const notice = await mergeReviewedTask('/task', project, task, review, 'owner', github, stillApproved, undefined, { waitingToRetry })
  expect(reviewExit(notice).kind).toBe('send back')
  expect(waitingToRetry).not.toHaveBeenCalled()
})

it('hears every line a command prints while keeping only the end', async () => {
  const { runShell: shell } = await vi.importActual<typeof import('../src/main/core/shell')>('../src/main/core/shell')
  const heard: string[] = []
  const script = "for (let i = 1; i <= 200; i++) console.log('line ' + i); process.stderr.write('last')"
  const result = await shell({ command: `"${process.execPath}" -e "${script}"`, cwd: tmpdir(), onLine: line => heard.push(line) })
  expect(heard).toEqual([...Array.from({ length: 200 }, (_, i) => `line ${i + 1}`), 'last'])
  expect(result.output.split('\n').length).toBeLessThanOrEqual(50)
  expect(result.output).not.toContain('line 100\n')
})
