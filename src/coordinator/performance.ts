import type { Coordinator } from './client'
import { logTimeBounds, normalizeNodeLoadCpu, type LogPage, type LogQuery } from '../shared/logs'

type Computer = { id: string; name: string }
const minuteMs = 60_000
const events = ['node.load', 'perf.counters', 'run.finished', 'check.finished', 'task.sent_back']
// The old percentile counters can estimate duration for known synchronous operations.
const legacySynchronous = /^(?:board\.(?:read|write)|task\.(?:read|write)|db\.write(?:\..+)?)$/

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function distribution(samples: Array<number | undefined>) {
  const values = samples.filter(value => value !== undefined).sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  const upper = values[middle]
  return {
    median: upper === undefined ? null : values.length % 2 ? upper : (values[middle - 1]! + upper) / 2,
    max: values.at(-1) ?? null,
  }
}

async function readComputer(client: Coordinator, self: Computer, node: Computer, filter: LogQuery, minutes: number) {
  const load: Array<Record<string, unknown>> = []
  const operations = new Map<string, { calls: number; mainThreadMs: number; estimated: boolean }>()
  const boardQueue = new Map<string, { notices: number; batches: number; mainThreadMs: number }>()
  const counts = { runsFinished: 0, checksFinished: 0, sendBacks: 0, failedMergeChecks: 0 }
  const cursors = new Set<string>()
  let cursor: string | null = null
  do {
    const query: LogQuery = { ...filter, cursor }
    const page: LogPage = await (node.id === self.id
      ? client.call<LogPage>('logs.query', [query])
      : client.call<LogPage>('nodes.call', [node.id, 'logs.query', [query]]))
    if (!Array.isArray(page?.entries) || page.cursor !== null && typeof page.cursor !== 'string'
      || page.truncated !== (page.cursor !== null)) throw new Error('Invalid journal response.')
    for (const entry of page.entries) {
      const data = record(entry.data)
      switch (entry.event) {
        case 'node.load': load.push(record(normalizeNodeLoadCpu(entry).data)); break
        case 'run.finished': counts.runsFinished++; break
        case 'task.sent_back': counts.sendBacks++; break
        case 'check.finished':
          if (data.reused === true) break
          counts.checksFinished++
          if (data.phase === 'merge' && data.status === 'failed') counts.failedMergeChecks++
          break
        case 'perf.counters':
          for (const [op, value] of Object.entries(data)) {
            if (op.startsWith('window.event.')) continue
            const metric = record(value)
            if (op.startsWith('board.queue.')) {
              const key = op.slice('board.queue.'.length)
              const totals = boardQueue.get(key) ?? { notices: 0, batches: 0, mainThreadMs: 0 }
              totals.notices += numeric(metric.notices) ?? 0
              totals.batches += numeric(metric.batches) ?? 0
              totals.mainThreadMs += numeric(metric.mainThreadMs) ?? 0
              boardQueue.set(key, totals)
              continue
            }
            const calls = numeric(metric.count)
            if (!calls) continue
            const measured = numeric(metric.mainThreadMs)
            const median = legacySynchronous.test(op) ? numeric(metric.p50Ms) : undefined
            const duration = measured ?? (median === undefined ? undefined : median * calls)
            if (duration === undefined) continue
            const totals = operations.get(op) ?? { calls: 0, mainThreadMs: 0, estimated: false }
            totals.calls += calls
            totals.mainThreadMs += duration
            totals.estimated ||= measured === undefined
            operations.set(op, totals)
          }
          break
      }
    }
    cursor = page.cursor
    if (cursor !== null) {
      if (cursors.has(cursor)) throw new Error('Journal repeated a page.')
      cursors.add(cursor)
    }
  } while (cursor !== null)

  const topOperations = [...operations].sort(([first, a], [second, b]) => b.mainThreadMs - a.mainThreadMs || first.localeCompare(second))
    .slice(0, 3).map(([operation, stats]) => ({ operation, ...stats, callsPerMinute: minutes > 0 ? stats.calls / minutes : null }))
  const processCpu = (name: 'main' | 'window' | 'gpu') => distribution(load.map(sample => numeric(record(sample[name]).cpuPct)))
  const electronProcessCpu = load.flatMap(sample => {
    const interval = record(sample.electronProcessCpu)
    const intervalMs = numeric(interval.intervalMs)
    if (interval.method !== 'cumulative' || !intervalMs) return []
    const window = numeric(interval.windowCpuPct)
    const gpu = numeric(interval.gpuCpuPct)
    return window === undefined && gpu === undefined ? [] : [{ intervalMs, window, gpu }]
  })
  const desktopCpu = (kind: 'window' | 'gpu') => {
    const values = electronProcessCpu.map(sample => sample[kind]).filter(value => value !== undefined)
    return { samples: values.length, ...distribution(values) }
  }
  return {
    loadSamples: load.length,
    cpuBusyPercent: distribution(load.map(sample => {
      const idle = numeric(sample.cpuIdlePct)
      return idle === undefined || idle > 100 ? undefined : 100 - idle
    })),
    loadPerCore: distribution(load.map(sample => {
      const average = numeric(sample.load1)
      const cores = numeric(sample.cores)
      return average === undefined || !cores ? undefined : average / cores
    })),
    memoryFreePercent: distribution(load.map(sample => numeric(sample.memFreePct))),
    runningAgents: distribution(load.map(sample => numeric(sample.runningAgents))),
    processCpuPercentOfOneCore: {
      main: processCpu('main'),
      window: processCpu('window'),
      gpu: processCpu('gpu'),
    },
    ...(electronProcessCpu.length === 0 ? {} : { electronProcessCpu: {
      samples: electronProcessCpu.length,
      intervalMs: distribution(electronProcessCpu.map(sample => sample.intervalMs)),
      windowCpuPercentOfOneCore: desktopCpu('window'),
      gpuCpuPercentOfOneCore: desktopCpu('gpu'),
    } }),
    eventLoopLagMs: {
      medianP99: distribution(load.map(sample => numeric(record(sample.eventLoopLagMs).p99))).median,
      worst: distribution(load.map(sample => numeric(record(sample.eventLoopLagMs).max))).max,
    },
    topOperations,
    ...(boardQueue.size === 0 ? {} : { boardQueue: Object.fromEntries(boardQueue) }),
    counts,
  }
}

export async function performanceReport(client: Coordinator, bounds: Pick<LogQuery, 'from' | 'to'>) {
  const end = bounds.to === undefined ? Date.now() : logTimeBounds({ to: bounds.to }).to
  const start = bounds.from === undefined ? end - 15 * minuteMs : logTimeBounds({ from: bounds.from }).from
  if (start > end) throw new Error('Choose a valid journal time range.')
  const from = new Date(start).toISOString()
  const to = new Date(end).toISOString()
  const [self, linked] = await Promise.all([client.call<Computer>('nodes.self'), client.call<Computer[]>('nodes.list')])
  const nodes = [self, ...linked.filter(node => node.id !== self.id)]
  const computers = await Promise.all(nodes.map(async node => {
    const identity = { id: node.id, name: node.name }
    try {
      const report = await readComputer(client, self, node, { from, to, eventPrefixes: events, limit: 2000 }, (end - start) / minuteMs)
      return { ...identity, answered: true, ...report }
    } catch (error) {
      return { ...identity, answered: false, error: error instanceof Error ? error.message : String(error) }
    }
  }))
  return { from, to, computers }
}
