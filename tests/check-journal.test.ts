import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Log } from '../src/main/core/log'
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
    ], onFinished: checkJournal(ctx.log, { taskId: 'task-1', taskCode: 'RT-1' }) })
    const lines = (await ctx.log.query({ eventPrefix: 'check.finished' })).entries.reverse()
    expect(lines.map(line => (line.data as any).status)).toEqual(['passed', 'failed', 'skipped'])
    for (const line of lines) {
      expect(line).toMatchObject({ taskId: 'task-1', taskCode: 'RT-1' })
      expect(line.data).toMatchObject({ durationMs: expect.any(Number), processors: expect.any(Number), loadavg: expect.any(Array) })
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

it('reports setup failures with their named files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-journal-'))
  const finished = vi.fn()
  try {
    writeFileSync(join(dir, 'perkos.json'), JSON.stringify({ setup: 'npm ci' }))
    vi.mocked(runShell).mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'FAIL package-lock.json' })
    await expect(runWorktreeSetup({ projectRoot: dir, worktreePath: dir, onFinished: finished })).rejects.toThrow('Worktree setup failed')
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ label: 'Setup', command: 'npm ci', status: 'failed' }), expect.any(Number), expect.stringContaining('FAIL package-lock.json'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
