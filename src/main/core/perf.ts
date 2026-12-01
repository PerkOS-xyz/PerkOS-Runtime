import type { ChildProcess } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { errorMonitor } from 'node:events'
import { getCallSites } from 'node:util'
import type { JournalEvent } from '../../shared/journal-events'
import type { LogFields } from '../../shared/logs'
import { MAIN_THREAD_BUSY, type MainThreadWarning } from '../../shared/main-thread'
import type { Log } from './log'

export const MINUTE_MS = 60_000

type Outcome = { failed?: boolean; timeout?: boolean }
type Fields = { projectId?: string; taskCode?: string; thresholdMs?: number }
type Samples = { durations: number[]; failures: number; timeouts: number; mainThreadMs?: number }
type BusyRun = { minutes: number; elapsedMs: number; calls: number; mainThreadMs: number }
const BOARD_QUEUE = 'board.queue.'
const boardTiming = new AsyncLocalStorage<{ record?: (ms: number) => void; measuring: boolean }>()

export class PerfJournal {
  private readonly samples = new Map<string, Samples>()
  private readonly traffic = new Map<string, { count: number; bytes: number }>()
  private readonly busy = new Map<string, BusyRun>()
  private readonly boardCallers = new Map<string, number>()
  private readonly boardQueue = new Map<string, { notices: number; batches: number; mainThreadMs: number }>()
  private lastFlush = performance.now()

  constructor(private readonly log: Pick<Log, 'write'>) {}

  networkRetry(fields: LogFields, data: { op: string; retry: number; pauseMs: number; error: string }): void {
    this.log.write('warn', 'network.retry', { ...fields, data })
  }

  tempNotRemoved(path: string, error: unknown, fields: LogFields): void {
    this.log.write('warn', 'run.temp_not_removed', {
      ...fields, data: { path, code: (error as NodeJS.ErrnoException | null)?.code ?? 'unknown' },
    })
  }

  warning(event: JournalEvent, fields: LogFields): void {
    this.log.write('warn', event, fields)
  }

  windowEvent(event: { type: string }): void {
    let bytes: number
    try { bytes = Buffer.byteLength(JSON.stringify(event)) } catch {
      // Silent: IPC can carry values JSON cannot measure.
      return
    }
    const totals = this.traffic.get(event.type) ?? { count: 0, bytes: 0 }
    totals.count += 1
    totals.bytes += bytes
    this.traffic.set(event.type, totals)
  }

  boardRead(caller: string): void {
    this.boardCallers.set(caller, (this.boardCallers.get(caller) ?? 0) + 1)
  }

  queue(topic: string, listener: string, notices: number, batches: number, mainThreadMs: number): void {
    const add = (key: string, count: number): void => {
      const totals = this.boardQueue.get(key) ?? { notices: 0, batches: 0, mainThreadMs: 0 }
      totals.notices += count
      totals.batches += batches
      totals.mainThreadMs += mainThreadMs
      this.boardQueue.set(key, totals)
    }
    add(BOARD_QUEUE + topic, listener === '' ? notices : 0)
    if (listener !== '') add(BOARD_QUEUE + topic + '.' + listener, notices)
  }

  start(op: string, fields: Fields = {}): (outcome?: Outcome, synchronous?: boolean) => void {
    const since = performance.now()
    return ({ failed, timeout } = {}, synchronous = false) => {
      const durationMs = performance.now() - since
      const samples: Samples = this.samples.get(op) ?? { durations: [], failures: 0, timeouts: 0 }
      this.samples.set(op, samples)
      samples.durations.push(durationMs)
      if (synchronous) samples.mainThreadMs = (samples.mainThreadMs ?? 0) + durationMs
      if (failed || timeout) samples.failures += 1
      if (timeout) samples.timeouts += 1
      const { thresholdMs = Infinity, projectId, taskCode } = fields
      if (timeout || durationMs > thresholdMs) {
        this.log.write('warn', 'perf.slow', { projectId, taskCode, data: { op, durationMs, timeout: timeout === true } })
      }
    }
  }

  private warnAboutBusyOperations(elapsedMs: number): void {
    // A missed sample cannot establish a streak across the gap.
    if (elapsedMs >= 2 * MINUTE_MS) {
      this.busy.clear()
      return
    }
    const thresholdMs = elapsedMs * 0.20
    for (const op of this.busy.keys()) {
      if ((this.samples.get(op)?.mainThreadMs ?? 0) <= thresholdMs) this.busy.delete(op)
    }
    for (const [op, { durations, mainThreadMs }] of this.samples) {
      if (mainThreadMs === undefined || mainThreadMs <= thresholdMs) continue
      const run = this.busy.get(op) ?? { minutes: 0, elapsedMs: 0, calls: 0, mainThreadMs: 0 }
      this.busy.set(op, run)
      if (run.minutes === 5) continue
      run.minutes += 1
      run.elapsedMs += elapsedMs
      run.calls += durations.length
      run.mainThreadMs += mainThreadMs
      if (run.minutes === 5) {
        const scale = MINUTE_MS / run.elapsedMs
        this.log.write('warn', MAIN_THREAD_BUSY, { data: {
          op, callsPerMinute: run.calls * scale, secondsPerMinute: run.mainThreadMs * scale / 1000,
        } satisfies Omit<MainThreadWarning, 'at'> })
      }
    }
  }

  flush(): void {
    const now = performance.now()
    const elapsedMs = now - this.lastFlush
    this.lastFlush = now
    this.warnAboutBusyOperations(elapsedMs)
    if (this.boardCallers.size > 0) {
      const callers = [...this.boardCallers].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10)
      this.boardCallers.clear()
      this.log.write('info', 'board.read.callers', { data: { callers: callers.map(([caller, count]) => ({ caller, count })) } })
    }
    if (this.samples.size === 0 && this.traffic.size === 0 && this.boardQueue.size === 0) return
    const data: Record<string, Record<string, number | undefined>> = Object.fromEntries([...this.samples].map(([op, { durations, failures, timeouts, mainThreadMs }]) => {
      durations.sort((a, b) => a - b)
      const count = durations.length
      return [op, {
        count, p50Ms: durations[Math.ceil(count * 0.50) - 1], p95Ms: durations[Math.ceil(count * 0.95) - 1],
        maxMs: durations.at(-1), failures, timeouts,
        ...(op === 'git.rev-parse' ? { totalMs: durations.reduce((sum, duration) => sum + duration, 0) } : {}),
        ...(mainThreadMs === undefined ? {} : { mainThreadMs }),
      }]
    }))
    this.samples.clear()
    for (const [type, totals] of this.traffic) data[`window.event.${type}`] = totals
    this.traffic.clear()
    for (const [key, totals] of this.boardQueue) data[key] = totals
    this.boardQueue.clear()
    this.log.write('info', 'perf.counters', { data })
  }
}

// The process owns the subprocess helpers, so they share the active core's journal.
const journals: PerfJournal[] = []

export function journalPerformance(log: Pick<Log, 'write'>): () => void {
  const journal = new PerfJournal(log)
  journals.push(journal)
  const timer = setInterval(() => journal.flush(), MINUTE_MS).unref()
  return () => {
    clearInterval(timer)
    const index = journals.indexOf(journal)
    if (index !== -1) journals.splice(index, 1)
  }
}

export function journalNetworkRetry(fields: LogFields, data: Parameters<PerfJournal['networkRetry']>[1]): void {
  journals.at(-1)?.networkRetry(fields, data)
}

export function journalTempNotRemoved(path: string, error: unknown, fields: LogFields): void {
  journals.at(-1)?.tempNotRemoved(path, error, fields)
}

/** One warning line in the active core's journal, for helpers that have no log of their own. */
export function journalWarning(event: JournalEvent, fields: LogFields): void {
  journals.at(-1)?.warning(event, fields)
}

export function countWindowEvent(event: { type: string }): void {
  journals.at(-1)?.windowEvent(event)
}

export function countBoardQueue(topic: string, listener: string, notices: number, batches = 0, mainThreadMs = 0): void {
  journals.at(-1)?.queue(topic, listener, notices, batches, mainThreadMs)
}

function measureBoardTime<T>(run: () => T): T {
  const timing = boardTiming.getStore()
  if (timing?.record === undefined || timing.measuring) return run()
  const started = performance.now()
  timing.measuring = true
  try { return run() }
  finally {
    timing.measuring = false
    timing.record(performance.now() - started)
  }
}

/** Count the callback's synchronous work and timed operations after it yields. */
export function timeBoardListener(run: () => void | Promise<void>, record: (ms: number) => void): void | Promise<void> {
  if (journals.length === 0) return run()
  const timing: NonNullable<ReturnType<typeof boardTiming.getStore>> = { record, measuring: false }
  const finish = (): void => { delete timing.record }
  try {
    const result = boardTiming.run(timing, () => measureBoardTime(run))
    if (result !== undefined) return result.finally(finish)
  } catch (error) {
    finish()
    throw error
  }
  finish()
}

const ignore = (): void => {}

export function timedBoardRead<T>(projectId: string, read: () => T): T {
  const journal = journals.at(-1)
  if (journal === undefined) return read()
  const site = getCallSites(3)[2]
  const file = site?.scriptName.split('/').pop()
  const caller = site === undefined ? 'unknown' : `${site.functionName || '<anonymous>'} ${file}:${site.lineNumber}:${site.columnNumber}`
  journal.boardRead(caller)
  return timed('board.read', read, { projectId, thresholdMs: 200 })
}

function start(op: string, fields?: Fields): (outcome?: Outcome, synchronous?: boolean) => void {
  return journals.at(-1)?.start(op, fields) ?? ignore
}

/** Keep synchronous returns synchronous. Returned failures can be classified without changing the result. */
export function timed<T>(op: string, fn: () => Promise<T>, fields?: Fields & { outcome?: (value: T) => Outcome }): Promise<T>
export function timed<T>(op: string, fn: () => T, fields?: Fields & { outcome?: (value: T) => Outcome }): T
export function timed<T>(op: string, fn: () => T | Promise<T>, fields?: Fields & { outcome?: (value: T) => Outcome }): T | Promise<T> {
  const finish = start(op, fields)
  const ok = (value: T, synchronous: boolean): T => { finish(fields?.outcome?.(value), synchronous); return value }
  const fail = (error: unknown, synchronous: boolean): never => {
    finish({ failed: true, timeout: error instanceof Error && error.name === 'TimeoutError' }, synchronous)
    throw error
  }
  let value: T | Promise<T>
  try { value = measureBoardTime(fn) } catch (error) { return fail(error, true) }
  return value instanceof Promise ? value.then(result => ok(result, false), error => fail(error, false)) : ok(value, true)
}

const cliRunning = new Map<string, number>()

export function cliProcessCounts(): Record<string, number> {
  return Object.fromEntries(cliRunning)
}

/**
 * Measure a launch and keep a count until the process closes. For finite commands,
 * pass their timeout signal to measure the completed command and classify timeouts.
 */
export function launchCli<T extends ChildProcess>(runtime: string, command: string, launch: () => T, completionSignal?: AbortSignal): T {
  const finish = start(`cli.${runtime}.${command}`)
  const failed = (): void => finish({ failed: true, timeout: completionSignal?.reason?.name === 'TimeoutError' })
  let child: T
  try { child = launch() } catch (error) {
    failed()
    throw error
  }
  child.once(errorMonitor, failed)
  child.once('spawn', () => {
    if (completionSignal === undefined) {
      finish()
      child.removeListener(errorMonitor, failed)
    }
    cliRunning.set(runtime, (cliRunning.get(runtime) ?? 0) + 1)
    child.once('close', () => {
      const remaining = cliRunning.get(runtime)! - 1
      if (remaining === 0) cliRunning.delete(runtime)
      else cliRunning.set(runtime, remaining)
    })
  })
  if (completionSignal !== undefined) {
    child.once('close', code => {
      // A spawn or abort error may already have ended the measurement.
      if (!child.listeners(errorMonitor).includes(failed)) return
      child.removeListener(errorMonitor, failed)
      finish({ failed: code !== 0, timeout: completionSignal.reason?.name === 'TimeoutError' })
    })
  }
  return child
}
