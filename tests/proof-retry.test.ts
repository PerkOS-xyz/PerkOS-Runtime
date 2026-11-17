import { afterEach, expect, it, vi } from 'vitest'
import { checkJournal, runChecks } from '../src/main/core/proof'
import type { Log } from '../src/main/core/log'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../src/main/core/git'
import { runShell } from '../src/main/core/shell'

vi.mock('../src/main/core/git', () => ({ git: vi.fn() }))
vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn() }))
afterEach(() => vi.resetAllMocks())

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
  expect(runShell).toHaveBeenLastCalledWith(expect.objectContaining({ command: "npx vitest run './tests/quiet.test.ts' './tests/other.test.ts'", env: { CI: '1' } }))
  expect(finished.mock.calls[0]?.[3]).toEqual({ own: [], untouched: ['tests/quiet.test.ts', 'tests/other.test.ts'] })
  expect(git).toHaveBeenCalledWith('/task', ['diff', '--no-renames', '--name-only', '-z', 'ancestor'])
})

it.each(['changed', 'added'])('keeps failures in %s task files failed and names them first', async kind => {
  setup('FAIL tests/own.test.ts > fails', kind === 'changed' ? 'tests/own.test.ts\0' : '', kind === 'added' ? 'tests/own.test.ts\0' : '')
  expect((await run())[0]).toMatchObject({ status: 'failed', note: expect.stringMatching(/^Task’s own failed files: tests\/own.test.ts.\nUntouched failed files: none/) })
  expect(runShell).toHaveBeenCalledTimes(1)
})

it('names both lists for a mixed failure without retrying', async () => {
  setup('FAIL tests/own.test.ts\nFAIL tests/quiet.test.ts', 'tests/own.test.ts\0')
  const write = vi.fn()
  const proof = await runChecks({ folder: '/task', full: false, checks: [{ label: 'Tests', command: 'npx vitest run' }], onFinished: checkJournal({ write } as unknown as Log, { taskId: 'task' }) })
  expect(proof[0]).toMatchObject({ status: 'failed', note: expect.stringMatching(/^Task’s own failed files: tests\/own.test.ts.\nUntouched failed files: tests\/quiet.test.ts/) })
  expect(write).toHaveBeenCalledWith('info', 'check.finished', expect.objectContaining({ data: expect.objectContaining({ ownFailedFiles: ['tests/own.test.ts'], untouchedFailedFiles: ['tests/quiet.test.ts'] }) }))
  expect(runShell).toHaveBeenCalledTimes(1)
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
