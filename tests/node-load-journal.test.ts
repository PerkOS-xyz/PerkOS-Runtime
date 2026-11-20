import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Db } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { MINUTE_MS } from '../src/main/core/perf'
import { electronLoad } from '../src/main/electron-load'
import * as nodeLoad from '../src/main/plugins/node-load'

vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  let ticks = 0
  return {
    ...os,
    cpus: () => {
      ticks += 1
      return Array.from({ length: 12 }, () => ({ times: { user: ticks, nice: 0, sys: 0, idle: ticks * 3, irq: 0 } }))
    },
    totalmem: () => 100,
    freemem: () => 50,
    loadavg: () => [1, 2, 3],
  }
})

it('journals one load sample each minute and attaches indexed database counts only on the hour', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-18T12:00:00Z'), toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] })
  const ctx = new Context()
  const write = vi.fn()
  const options = electronLoad(() => [
    { pid: 1, type: 'Tab', creationTime: 0, cpu: { percentCPUUsage: 7.08, idleWakeupsPerSecond: 0 }, memory: { workingSetSize: 4096, peakWorkingSetSize: 4096 } },
    { pid: 2, type: 'GPU', creationTime: 0, cpu: { percentCPUUsage: 2.5, idleWakeupsPerSecond: 0 }, memory: { workingSetSize: 6144, peakWorkingSetSize: 6144 } },
  ])
  try {
    ctx.provide('nodes')
    ctx.set('nodes', { self: () => ({ id: 'self' }) })
    ctx.provide('log')
    ctx.set('log', { write })
    ctx.provide('work')
    ctx.set('work', { builderSlots: () => 2, getBuilderLimit: () => 'auto', load: () => ({ agents: 2, reviews: 1, checks: 0, merges: 0, queued: 1 }) })
    ctx.provide('projects')
    ctx.set('projects', {
      list: () => [{ id: 'project' }],
      board: () => [
        { id: 'held', ownerNode: 'self', status: 'Backlog', dispatchState: 'held' },
        { id: 'merge', ownerNode: 'self', status: 'Review', dispatchState: 'awaiting_merge' },
        { id: 'remote-merge', ownerNode: 'remote', status: 'Review', dispatchState: 'awaiting_merge' },
      ],
      reviewSummaries: () => [{ nodeId: 'self', state: 'queued' }, { nodeId: 'remote', state: 'queued' }],
    })
    await ctx.plugin(Db, { dataDir: '.', file: ':memory:' })
    await ctx.plugin(nodeLoad, options)
    const samples = () => write.mock.calls.filter(([, event]) => event === 'node.load').map(([, , fields]) => fields.data)
    const oplog = new OpLog(ctx.db.database, 'self', ctx.db.transaction)
    oplog.write('global', 'node', 'self', { agents: [] })

    vi.advanceTimersByTime(MINUTE_MS - 1)
    expect(samples()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(ctx.nodeLoad.read().latest?.app).toEqual({
      cpuUnit: 'percentOfOneCore', cpuPercent: expect.closeTo(115, 1), memoryBytes: 10 * 1024 ** 2,
    })
    expect(samples()).toEqual([{
      load1: 1, cores: 12, cpuIdlePct: 75, memFreePct: 50,
      main: { cpuPct: expect.any(Number), rssMb: expect.any(Number), heapUsedMb: expect.any(Number) },
      processCpuUnit: 'percentOfOneCore',
      window: { cpuPct: expect.closeTo(85, 1), memoryMb: 4 },
      gpu: { cpuPct: 30, memoryMb: 6 },
      eventLoopLagMs: null, runningAgents: 3, cliProcs: {}, checkLineDepth: 0,
      reviewsQueued: 1, readyHeld: 1, awaitingMerge: 1,
    }])
    const peer = new OpLog(ctx.db.database, 'peer', ctx.db.transaction)
    const previous = peer.write('global', 'node', 'peer', { agents: [] })[0]!
    oplog.apply('global', [{ ...previous, id: 'delayed', node: 'delayed-peer', at: '2026-11-16T12:00:00Z' }])
    vi.advanceTimersByTime(59 * MINUTE_MS - 1)
    expect(samples()).toHaveLength(59)
    expect(samples().every(sample => sample.db === undefined)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(samples()).toHaveLength(60)
    expect(samples().at(-1).db).toEqual({ bytes: 0, walBytes: 0, opsRows: 3, opsWrittenLastHour: { 'node/agents': 2 } })
    vi.advanceTimersByTime(MINUTE_MS)
    expect(samples()).toHaveLength(61)
    expect(samples().at(-1).db).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})
