import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { cliProcessCounts, journalPerformance, launchCli, MINUTE_MS, PerfJournal, timed, timedBoardRead } from '../src/main/core/perf'
import { MAIN_THREAD_BUSY } from '../src/shared/main-thread'

afterEach(() => vi.useRealTimers())

function busyMinute(ms = 6500): void {
  for (let call = 0; call < 2; call++) timed('task.read', () => vi.advanceTimersByTime(ms))
  vi.advanceTimersByTime(MINUTE_MS - 2 * ms)
}

it('warns once after five busy minutes and rearms after a quiet minute', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  const warnings = () => write.mock.calls.filter(([, event]) => event === MAIN_THREAD_BUSY)
  try {
    for (let minute = 0; minute < 4; minute++) busyMinute()
    expect(warnings()).toEqual([])
    busyMinute(7500)
    const expected = ['warn', MAIN_THREAD_BUSY, { data: { op: 'task.read', callsPerMinute: 2, secondsPerMinute: 13.4 } }]
    expect(warnings()).toEqual([expected])
    for (let minute = 0; minute < 6; minute++) busyMinute()
    expect(warnings()).toEqual([expected])
    vi.advanceTimersByTime(MINUTE_MS)
    for (let minute = 0; minute < 5; minute++) busyMinute()
    expect(warnings()).toHaveLength(2)
  } finally { stop() }
})

it('ignores short bursts, the exact threshold, and wall time waiting for promises', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  try {
    for (let minute = 0; minute < 4; minute++) busyMinute()
    busyMinute(6000)
    for (let minute = 0; minute < 4; minute++) busyMinute()
    for (let minute = 0; minute < 5; minute++) {
      const pending = timed('task.read', () => new Promise<void>(resolve => {
        setTimeout(resolve, 20_000)
      }))
      await vi.advanceTimersByTimeAsync(20_000)
      await pending
      vi.advanceTimersByTime(40_000)
    }
    expect(write.mock.calls.filter(([, event]) => event === MAIN_THREAD_BUSY)).toEqual([])
  } finally { stop() }
})

it('flushes per-minute percentiles for operations that ran, with immediate slow and timeout warnings', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  try {
    for (const ms of [95, 10, 80, 100, 40, 50, 60, 20, 30, 70, 90, 110, 120, 130, 140, 150, 160, 170, 180, 190]) {
      const result = timed('board.read', () => {
        vi.advanceTimersByTime(ms)
        return 'board'
      }, { thresholdMs: 180, projectId: 'project' })
      expect(result).toBe('board')
    }
    const failure = new DOMException('timeout details', 'TimeoutError')
    await expect(timed('git.status', async () => { throw failure }, { thresholdMs: 2000 })).rejects.toBe(failure)

    expect(write.mock.calls).toEqual([
      ['warn', 'perf.slow', { projectId: 'project', taskCode: undefined, data: { op: 'board.read', durationMs: 190, timeout: false } }],
      ['warn', 'perf.slow', { projectId: undefined, taskCode: undefined, data: { op: 'git.status', durationMs: 0, timeout: true } }],
    ])
    vi.advanceTimersByTime(MINUTE_MS - performance.now() - 1)
    expect(write).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1)
    expect(write).toHaveBeenLastCalledWith('info', 'perf.counters', { data: {
      'board.read': { count: 20, p50Ms: 95, p95Ms: 180, maxMs: 190, failures: 0, timeouts: 0, mainThreadMs: 1995 },
      'git.status': { count: 1, p50Ms: 0, p95Ms: 0, maxMs: 0, failures: 1, timeouts: 1 },
    } })
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledTimes(3)
  } finally { stop() }
})

it('counts launches by runtime and command and keeps only live CLI processes in the load count', () => {
  vi.useFakeTimers()
  const write = vi.fn()
  const stop = journalPerformance({ write })
  const child = new EventEmitter() as ChildProcess
  try {
    expect(launchCli('codex', 'login.status', () => child)).toBe(child)
    child.emit('spawn')
    expect(cliProcessCounts()).toEqual({ codex: 1 })
    child.emit('close')
    expect(cliProcessCounts()).toEqual({})
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledWith('info', 'perf.counters', { data: {
      'cli.codex.login.status': expect.objectContaining({ count: 1, failures: 0 }),
    } })
  } finally { stop() }
})

it('reports the ten busiest board callers once per minute and counts rebuilds separately', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  const read = () => timedBoardRead('project', () => 'board')
  function dashboard() { return read() }
  try {
    timed('board.rebuild', () => 'store')
    expect(dashboard()).toBe('board')
    expect(dashboard()).toBe('board')
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledWith('info', 'board.read.callers', { data: { callers: [
      { caller: expect.stringMatching(/dashboard.*perf\.test\.ts/), count: 2 },
    ] } })
    expect(write).toHaveBeenCalledWith('info', 'perf.counters', { data: {
      'board.read': expect.objectContaining({ count: 2 }),
      'board.rebuild': expect.objectContaining({ count: 1 }),
    } })
    write.mockClear()
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).not.toHaveBeenCalled()

    const journal = new PerfJournal({ write })
    for (let i = 1; i <= 12; i++) {
      for (let read = 0; read < i; read++) journal.boardRead(`caller ${i}`)
    }
    journal.flush()
    expect(write).toHaveBeenCalledExactlyOnceWith('info', 'board.read.callers', { data: { callers:
      Array.from({ length: 10 }, (_, i) => ({ caller: `caller ${12 - i}`, count: 12 - i })),
    } })
  } finally { stop() }
})

it('records a timed-out status command once even when the child emits both error and close', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  const controller = new AbortController()
  const child = new EventEmitter() as ChildProcess
  child.on('error', () => {})
  try {
    launchCli('codex', 'login.status', () => child, controller.signal)
    child.emit('spawn')
    vi.advanceTimersByTime(1500)
    controller.abort(new DOMException('internal timeout details', 'TimeoutError'))
    child.emit('error', new Error('process failed'))
    child.emit('close', null)
    expect(cliProcessCounts()).toEqual({})
    expect(write).toHaveBeenCalledWith('warn', 'perf.slow', expect.objectContaining({
      data: { op: 'cli.codex.login.status', durationMs: 1500, timeout: true },
    }))
    vi.advanceTimersByTime(MINUTE_MS - 1500)
    expect(write).toHaveBeenLastCalledWith('info', 'perf.counters', { data: {
      'cli.codex.login.status': { count: 1, p50Ms: 1500, p95Ms: 1500, maxMs: 1500, failures: 1, timeouts: 1 },
    } })
  } finally { stop() }
})

it('labels a Codex sign-in status command at the CLI entry point', async () => {
  if (process.platform === 'win32') return
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { runCli } = await import('../src/main/core/cli')
  const dir = mkdtempSync(join(tmpdir(), 'perkos-perf-'))
  const binary = join(dir, 'codex')
  vi.useFakeTimers()
  const write = vi.fn()
  const stop = journalPerformance({ write })
  try {
    writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    expect((await runCli(binary, ['login', 'status'])).code).toBe(0)
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledWith('info', 'perf.counters', { data: {
      'cli.codex.login.status': expect.objectContaining({ count: 1, failures: 0 }),
    } })
  } finally {
    stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
