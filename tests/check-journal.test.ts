import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Log } from '../src/main/core/log'
import { CheckLine } from '../src/main/core/check-line'
import { checkJournal, runChecks } from '../src/main/core/proof'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'
import { runShell } from '../src/main/core/shell'

vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn() }))

it('journals each completed check with timing, load and bounded, redacted failure names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-journal-'))
  const ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  try {
    vi.mocked(runShell).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: 'passed' })
      .mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: [
        'FAIL tests/menu.test.ts > serves soup',
        'src/menu.ts(2,3): error TS2322: wrong type',
        `FAIL ${'x'.repeat(1100)}`,
        'FAIL token=private',
        ...Array.from({ length: 8 }, (_, i) => `FAIL tests/${i}.test.ts`),
        'instructions and source should never enter the journal',
      ].join('\n') })
    await runChecks({ folder: dir, full: false, checks: [
      { label: 'Typecheck', command: 'npm run typecheck' },
      { label: 'Tests', command: 'npm test' },
      { label: 'Other', command: 'unsafe' },
    ], onFinished: checkJournal(ctx.log, { taskId: 'task-1', taskCode: 'RT-1', attemptId: 'task-1:2' }) })
    const lines = (await ctx.log.query({ eventPrefix: 'check.finished' })).entries.reverse()
    expect(lines.map(line => (line.data as any).status)).toEqual(['passed', 'failed', 'skipped'])
    for (const line of lines) {
      expect(line).toMatchObject({ taskId: 'task-1', taskCode: 'RT-1', attemptId: 'task-1:2' })
      expect(line.data).toMatchObject({ phase: 'work', kind: 'build', startLoad: expect.any(Array), durationMs: expect.any(Number), processors: expect.any(Number), loadavg: expect.any(Array) })
      expect((line.data as any).durationMs).toBeGreaterThanOrEqual(0)
    }
    expect((lines[1]!.data as any).failingNames).toEqual([
      'tests/menu.test.ts > serves soup', 'src/menu.ts', '[redacted]', 'tests/0.test.ts', 'tests/1.test.ts',
    ])
    const encoded = JSON.stringify(lines)
    expect(encoded).not.toContain('private')
    expect(encoded).not.toContain('instructions and source')
    expect(encoded).not.toContain('x'.repeat(1001))
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])('journals real elapsed time for a queued check (aborted: %s)', async aborted => {
  const dir = mkdtempSync(join(tmpdir(), 'check-wait-'))
  const ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  const pool = new CheckLine({ cores: () => 4, load: () => load })
  let load = 1
  const stop = new AbortController()
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const running = pool.run({ code: 'RT-1' }, () => hold)
  const checks = vi.fn(async () => {})
  const fields = { projectId: 'project', taskId: 'task-2', taskCode: 'RT-2', attemptId: 'task-2:1', runId: 'run', mergeAttemptId: 'merge-attempt' }
  const waiting = pool.run({ code: 'RT-2', kind: 'merge', signal: stop.signal, log: ctx.log, fields }, checks)
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(checks).not.toHaveBeenCalled()
    load = 2
    if (aborted) {
      stop.abort()
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      expect(checks).not.toHaveBeenCalled()
    } else {
      release()
      await waiting
      expect(checks).toHaveBeenCalledOnce()
    }
    const events = (await ctx.log.query({ attemptId: fields.attemptId })).entries.reverse()
    expect(events.map(event => event.event)).toEqual(['check.waiting', aborted ? 'check.abandoned' : 'check.started'])
    for (const event of events) {
      expect(event).toMatchObject({ ...fields, data: { phase: 'merge', kind: 'merge', tasksAhead: 1 } })
    }
    expect(events[0]?.data).toMatchObject({ runningTaskCode: 'RT-1' })
    expect(events[1]?.data).toMatchObject(aborted ? { waitMs: expect.any(Number) } : { waited: true, startLoad: 2 })
    expect((events[1]?.data as { waitMs: number }).waitMs).toBeGreaterThanOrEqual(10)
  } finally {
    release()
    await running
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reports setup failures with their named files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-journal-'))
  const finished = vi.fn()
  try {
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ setup: 'npm ci' }))
    vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'FAIL package-lock.json' })
    await expect(runWorktreeSetup({ projectRoot: dir, worktreePath: dir, onFinished: finished })).rejects.toThrow('Worktree setup failed')
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ label: 'Setup', command: 'npm ci', status: 'failed' }), expect.any(Number), expect.stringContaining('FAIL package-lock.json'), undefined, expect.any(Array))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('records the worker cap and the runner-reported effective limit independently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-workers-'))
  const write = vi.fn()
  vi.stubEnv('PERKOS_TEST_MAX_WORKERS', undefined)
  try {
    vi.mocked(runShell).mockImplementationOnce(async ({ env, onLine }) => {
      expect(env).toMatchObject({ PERKOS_TEST_MAX_WORKERS: '6', PERKOS_REPORT_TEST_WORKERS: '1' })
      onLine?.('PERKOS_TEST_WORKERS=4')
      return { code: 0, signal: null, timedOut: false, output: '' }
    }).mockResolvedValueOnce({ code: 0, signal: null, timedOut: false, output: '' })
    const onFinished = checkJournal({ write } as never, { mergeAttemptId: 'merge-id' }, { kind: 'merge' })
    const check = { label: 'Tests', command: 'npm test' }
    for (let index = 0; index < 2; index++) {
      await runChecks({ folder: dir, full: true, checks: [check], measureWorkers: true, workers: 6, onFinished })
    }
    expect(write.mock.calls.map(([, , { data }]) => [data.workerCap, data.effectiveWorkers])).toEqual([[6, 4], [6, null]])
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})
