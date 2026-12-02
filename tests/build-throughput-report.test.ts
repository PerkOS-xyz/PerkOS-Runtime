import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import type { JournalEvent } from '../src/shared/journal-events'
import type { LogEntry } from '../src/shared/logs'

const script = fileURLToPath(new URL('../scripts/measure-build-throughput.mjs', import.meta.url))
const from = '2026-11-16T00:00:00.000Z'
const to = '2026-11-16T00:01:00.000Z'
const roots: string[] = []

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function journalDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-throughput-'))
  roots.push(dir)
  return dir
}

function journal(dir: string, day: string, ...entries: (LogEntry | string)[]): string {
  const path = join(dir, `${day}.jsonl`)
  writeFileSync(path, entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') + '\n')
  return path
}

function entry(nodeId: string, run: number, event: JournalEvent, seconds: number): LogEntry {
  return {
    ts: new Date(Date.parse(from) + seconds * 1000).toISOString(),
    level: 'info', event, nodeId, computer: 'Builder', projectId: 'project', taskId: 'task', taskCode: 'TASK-1',
    attemptId: 'task:1', runId: `00000000-0000-4000-8000-${String(run).padStart(12, '0')}`, agentId: 'agent',
    reviewId: null, pr: null, mergeAttemptId: null, by: 'sparky', msg: '',
    data: event === 'task.started' ? { runtime: 'builtin', queuedMs: 0 }
      : event === 'task.run_finished' ? { runtime: 'builtin', durationMs: 10_000 } : null,
  }
}

function runReport(paths: string[], start = from, end = to) {
  return spawnSync(process.execPath, [script, '--from', start, '--to', end, ...paths], { encoding: 'utf8', timeout: 5000 })
}

function report(paths: string[], start = from, end = to): unknown {
  const result = runReport(paths, start, end)
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout)
}

it('counts distinct runs per node and measures overlap across unordered journal files', () => {
  const studio = journal(journalDir(), '2026-11-16',
    entry('studio', 1, 'task.run_finished', 30), entry('studio', 2, 'task.run_finished', 40),
    entry('studio', 2, 'task.started', 20), entry('studio', 1, 'task.started', 10),
  )
  const mini = journalDir()
  journal(mini, '2026-11-16',
    entry('mini', 2, 'task.started', 40), entry('mini', 1, 'task.run_finished', 40),
    entry('mini', 1, 'task.started', 10), entry('mini', 2, 'task.run_finished', 50),
    entry('mini', 3, 'task.started', 40), entry('mini', 3, 'task.run_finished', 40),
  )
  expect(report([studio, mini, studio])).toEqual({ from, to, nodes: [
    { nodeId: 'mini', started: 3, finished: 3, peakConcurrent: 1 },
    { nodeId: 'studio', started: 2, finished: 2, peakConcurrent: 2 },
  ] })
})

it('includes builds already active at the start and uses a half-open interval', () => {
  const dir = journalDir()
  journal(dir, '2026-11-15',
    entry('studio', 1, 'task.started', -20), entry('studio', 2, 'task.started', -10),
    entry('mini', 1, 'task.started', -10),
  )
  journal(dir, '2026-11-16',
    entry('studio', 1, 'task.run_finished', 0), entry('studio', 2, 'task.run_finished', 30),
    entry('studio', 3, 'task.started', 0), entry('studio', 3, 'task.run_finished', 60),
    entry('studio', 4, 'task.started', 60), entry('studio', 4, 'task.run_finished', 70),
    entry('mini', 1, 'task.run_finished', 70),
  )
  expect(report([dir], '2026-11-15T19:00:00-05:00', to)).toEqual({ from, to, nodes: [
    { nodeId: 'mini', started: 0, finished: 0, peakConcurrent: 1 },
    { nodeId: 'studio', started: 1, finished: 2, peakConcurrent: 2 },
  ] })
})

it('reports no nodes for an empty interval or an interval with no build activity', () => {
  const dir = journalDir()
  journal(dir, '2026-11-15',
    entry('studio', 1, 'task.started', -10), entry('studio', 1, 'task.run_finished', -5),
  )
  journal(dir, '2026-11-16', entry('studio', 2, 'task.started', 10))
  const later = '2026-11-16T00:00:05.000Z'
  expect(report([dir], later, later)).toEqual({ from: later, to: later, nodes: [] })
  expect(report([dir], from, later)).toEqual({ from, to: later, nodes: [] })
})

it('uses only the observed endpoints when journal events are incomplete', () => {
  const path = journal(journalDir(), '2026-11-16',
    entry('mini', 1, 'task.run_finished', 30), entry('studio', 1, 'task.started', 5),
    entry('studio', 1, 'task.finished', 10), entry('studio', 2, 'task.started', 15),
    entry('studio', 2, 'task.run_finished', 20),
    { ...entry('unknown', 2, 'task.run_finished', 20), runId: null },
    { ...entry('', 3, 'task.started', 20) },
    { ...entry('unknown', 3, 'task.started', 20), ts: '' },
    JSON.stringify(entry('unknown', 4, 'task.run_finished', 35)).slice(0, -5),
  )
  expect(report([path])).toEqual({ from, to, nodes: [
    { nodeId: 'mini', started: 0, finished: 1, peakConcurrent: 0 },
    { nodeId: 'studio', started: 2, finished: 1, peakConcurrent: 2 },
  ] })
})

it('rejects reversed intervals and time arguments without a timezone', () => {
  const dir = journalDir()
  for (const result of [runReport([dir], to, from), runReport([dir], '2026-11-16T00:00:00')]) {
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Provide --from and --to in chronological order')
  }
})
