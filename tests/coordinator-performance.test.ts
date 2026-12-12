import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Coordinator } from '../src/coordinator/client'
import { callTool, tools } from '../src/coordinator/tools'
import { readJournal } from '../src/main/core/journal-read'
import type { LogQuery } from '../src/shared/logs'

const time = (minute: number) => new Date(Date.UTC(2026, 10, 20, 12, minute)).toISOString()
const line = (minute: number, event: string, data: unknown = {}) => ({ ts: time(minute), event, level: 'info', data })
const computers = [{ id: 'local', name: 'Local' }, { id: 'remote', name: 'Remote' }, { id: 'offline', name: 'Offline' }]
let dir: string | undefined
afterEach(async () => {
  vi.useRealTimers()
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

async function fixture(additionalSamples: unknown[] = []) {
  const root = dir = await mkdtemp(join(tmpdir(), 'perkos-performance-'))
  const journals = {
    local: [
      line(14, 'node.load', { cpuIdlePct: 0 }),
      line(15, 'node.load', { cores: 8, load1: 4, cpuIdlePct: 70, memFreePct: 60, runningAgents: 1,
        main: { cpuPct: 45 }, window: { cpuPct: 5 }, gpu: { cpuPct: 0 }, eventLoopLagMs: { p99: 10, max: 17 } }),
      line(16, 'run.finished', { secret: 'do not report' }),
      line(16, 'task.run_finished'),
      line(18, 'check.finished', { phase: 'work', status: 'failed' }),
      line(19, 'check.finished', { phase: 'merge', status: 'failed' }),
      line(19, 'check.finished', { phase: 'merge', status: 'failed', reused: true }),
      line(20, 'task.sent_back'),
      line(20, 'task.sent_back.extra'),
      line(21, 'perf.counters', {
        'task.read': { count: 15, p50Ms: 10 },
        'db.write': { count: 6, mainThreadMs: 20 },
        'git.status': { count: 12, p50Ms: 3000 },
        'window.event.task': { count: 100, bytes: 10000 },
        'board.queue.tasks': { notices: 500, batches: 2, mainThreadMs: 14 },
        'board.queue.tasks.scheduler': { notices: 500, batches: 2, mainThreadMs: 14 },
      }),
      line(24, 'perf.counters', {
        'task.read': { count: 15, mainThreadMs: 100 },
        'board.read': { count: 3, mainThreadMs: 30 },
        'task.write': { count: 15, mainThreadMs: 10 },
        'board.queue.tasks': { notices: 20, batches: 1, mainThreadMs: 2 },
        'board.queue.tasks.scheduler': { notices: 20, batches: 1, mainThreadMs: 2 },
      }),
      line(30, 'node.load', { cores: 12, processCpuUnit: 'percentOfOneCore', load1: 12, cpuIdlePct: 10, memFreePct: 20, runningAgents: 3,
        main: { cpuPct: 105 }, window: { cpuPct: 85 }, gpu: { cpuPct: 30 }, eventLoopLagMs: { p99: 30, max: 90 } }),
      line(31, 'run.finished'),
      ...additionalSamples,
    ],
    remote: [
      line(10, 'node.load', { cores: 4, load1: 6, cpuIdlePct: 50 }),
      line(20, 'node.load', { cores: 4, load1: 1, cpuIdlePct: null, main: { cpuPct: 0 } }),
      line(22, 'run.finished'),
    ],
  }
  await Promise.all(Object.entries(journals).map(async ([id, entries]) => {
    await mkdir(join(root, id))
    await writeFile(join(root, id, '2026-11-20.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  }))
  const call = vi.fn(async (method: string, args: unknown[] = []) => {
    if (method === 'nodes.self') return computers[0]
    if (method === 'nodes.list') return computers.slice(1)
    if (method === 'logs.query') return readJournal(join(root, 'local'), { ...args[0] as LogQuery, limit: 2 }, entry => entry)
    if (method === 'nodes.call' && args[1] === 'logs.query') {
      if (args[0] === 'offline') throw new Error('Link timed out.')
      const [filter] = args[2] as LogQuery[]
      return readJournal(join(root, String(args[0])), { ...filter, limit: 2 }, entry => entry)
    }
    throw new Error('Unexpected call ' + method)
  })
  return { client: { call } as unknown as Coordinator, call }
}

it('lists performance and reports the last 15 minutes across two paged journals and a missing computer', async () => {
  vi.setSystemTime(new Date(time(30)))
  const { client, call } = await fixture()
  expect(tools.find(tool => tool.name === 'performance')?.inputSchema).toMatchObject({
    properties: { from: { type: 'string' }, to: { type: 'string' } }, required: [],
  })
  const result = await callTool(client, 'performance', {})
  expect(result).toEqual({
    from: time(15), to: time(30),
    computers: [
      { ...computers[0], answered: true, loadSamples: 2,
        cpuBusyPercent: { median: 60, max: 90 }, loadPerCore: { median: 0.75, max: 1 },
        memoryFreePercent: { median: 40, max: 60 }, runningAgents: { median: 2, max: 3 },
        processCpuPercentOfOneCore: { main: { median: 75, max: 105 }, window: { median: 62.5, max: 85 }, gpu: { median: 15, max: 30 } },
        eventLoopLagMs: { medianP99: 20, worst: 90 },
        topOperations: [
          { operation: 'task.read', calls: 30, mainThreadMs: 250, estimated: true, callsPerMinute: 2 },
          { operation: 'board.read', calls: 3, mainThreadMs: 30, estimated: false, callsPerMinute: 0.2 },
          { operation: 'db.write', calls: 6, mainThreadMs: 20, estimated: false, callsPerMinute: 0.4 },
        ],
        boardQueue: {
          tasks: { notices: 520, batches: 3, mainThreadMs: 16 },
          'tasks.scheduler': { notices: 520, batches: 3, mainThreadMs: 16 },
        },
        counts: { runsFinished: 1, checksFinished: 2, sendBacks: 1, failedMergeChecks: 1 },
      },
      { ...computers[1], answered: true, loadSamples: 1,
        cpuBusyPercent: { median: null, max: null }, loadPerCore: { median: 0.25, max: 0.25 },
        memoryFreePercent: { median: null, max: null }, runningAgents: { median: null, max: null },
        processCpuPercentOfOneCore: { main: { median: 0, max: 0 }, window: { median: null, max: null }, gpu: { median: null, max: null } },
        eventLoopLagMs: { medianP99: null, worst: null }, topOperations: [],
        counts: { runsFinished: 1, checksFinished: 0, sendBacks: 0, failedMergeChecks: 0 },
      },
      { ...computers[2], answered: false, error: 'Link timed out.' },
    ],
  })
  expect(call.mock.calls.some(([method, args]) => method === 'logs.query' && (args?.[0] as LogQuery).cursor !== null)).toBe(true)
})

it('uses explicit bounds for each computer and rejects invalid windows before reading', async () => {
  const { client, call } = await fixture()
  await expect(callTool(client, 'performance', { from: time(20), to: time(10) })).rejects.toThrow('valid journal time range')
  await expect(callTool(client, 'performance', { from: 'yesterday' })).rejects.toThrow('valid journal time range')
  expect(call).not.toHaveBeenCalled()
  await expect(callTool(client, 'performance', { from: time(10), to: time(21) })).resolves.toMatchObject({
    from: time(10), to: time(21),
    computers: [
      { loadSamples: 2, topOperations: [
        { operation: 'task.read', callsPerMinute: 15 / 11 },
        { operation: 'db.write', callsPerMinute: 6 / 11 },
      ] },
      { loadSamples: 2, cpuBusyPercent: { median: 50, max: 50 }, counts: { runsFinished: 0 } },
      { answered: false },
    ],
  })
})

it('keeps cumulative desktop intervals separate from previous CPU samples', async () => {
  const { client } = await fixture([
    line(25, 'node.load', { electronProcessCpu: { method: 'cumulative', intervalMs: 58_000, windowCpuPct: 10, gpuCpuPct: 0 } }),
    line(26, 'node.load', { electronProcessCpu: { method: 'cumulative', intervalMs: 62_000, windowCpuPct: 30, gpuCpuPct: null } }),
    line(27, 'node.load', { electronProcessCpu: { method: 'cumulative', intervalMs: null, windowCpuPct: 200, gpuCpuPct: null } }),
    line(28, 'node.load', { electronProcessCpu: { method: 'cumulative', intervalMs: 60_000, windowCpuPct: -1, gpuCpuPct: null } }),
    line(29, 'node.load', { electronProcessCpu: { method: 'instant', intervalMs: 65_000, windowCpuPct: 200, gpuCpuPct: 200 } }),
  ])
  const result = await callTool(client, 'performance', { from: time(15), to: time(30) }) as { computers: unknown[] }
  expect(result.computers[0]).toMatchObject({
    electronProcessCpu: {
      samples: 2, intervalMs: { median: 60_000, max: 62_000 },
      windowCpuPercentOfOneCore: { samples: 2, median: 20, max: 30 }, gpuCpuPercentOfOneCore: { samples: 1, median: 0, max: 0 },
    },
    processCpuPercentOfOneCore: { window: { median: 62.5, max: 85 }, gpu: { median: 15, max: 30 } },
  })
  expect(result.computers[1]).not.toHaveProperty('electronProcessCpu')
})
