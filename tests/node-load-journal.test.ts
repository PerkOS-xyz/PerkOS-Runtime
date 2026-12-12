import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProcessMetric } from 'electron'
import { expect, it, vi } from 'vitest'
import { Db } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { MINUTE_MS } from '../src/main/core/perf'
import { builderCapacity } from '../src/main/core/work'
import { readCpuTemperature } from '../src/main/plugins/node-load/temperature'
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
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  vi.useFakeTimers({ now: new Date('2026-11-18T12:00:00Z'), toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] })
  const ctx = new Context()
  const write = vi.fn()
  const options = electronLoad(() => [
    { pid: 1, type: 'Tab', creationTime: 10, cpu: { percentCPUUsage: 7.08, idleWakeupsPerSecond: 0,
      cumulativeCPUUsage: performance.now() / 5000 }, memory: { workingSetSize: 4096, peakWorkingSetSize: 4096 } },
    { pid: 2, type: 'GPU', creationTime: 10, cpu: { percentCPUUsage: 2.5, idleWakeupsPerSecond: 0,
      cumulativeCPUUsage: performance.now() / 20_000 }, memory: { workingSetSize: 6144, peakWorkingSetSize: 6144 } },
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
      boardSnapshot: () => new Map([['project', { project: { id: 'project' }, tasks: [
        { id: 'held', ownerNode: 'self', status: 'Backlog', dispatchState: 'held' },
        { id: 'merge', ownerNode: 'self', status: 'Review', dispatchState: 'awaiting_merge' },
        { id: 'remote-merge', ownerNode: 'remote', status: 'Review', dispatchState: 'awaiting_merge' },
      ] }]]),
      reviewSummaries: () => [{ nodeId: 'self', state: 'queued' }, { nodeId: 'remote', state: 'queued' }],
    })
    await ctx.plugin(Db, { dataDir: '.', file: ':memory:' })
    let windowState: 'visible' | 'minimized' = 'visible'
    await ctx.plugin(nodeLoad, { ...options, windowState: () => windowState })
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
      windowState: 'visible',
      window: { cpuPct: expect.closeTo(85, 1), memoryMb: 4 },
      gpu: { cpuPct: 30, memoryMb: 6 },
      electronProcessCpu: { method: 'cumulative', intervalMs: null, windowCpuPct: null, gpuCpuPct: null },
      eventLoopLagMs: null, runningAgents: 3, cliProcs: {}, checkLineDepth: 0,
      reviewsQueued: 1, readyHeld: 1, awaitingMerge: 1,
    }])
    const peer = new OpLog(ctx.db.database, 'peer', ctx.db.transaction)
    const previous = peer.write('global', 'node', 'peer', { agents: [] })[0]!
    oplog.apply('global', [{ ...previous, id: 'delayed', node: 'delayed-peer', at: '2026-11-16T12:00:00Z' }])
    windowState = 'minimized'
    vi.advanceTimersByTime(59 * MINUTE_MS - 1)
    expect(samples()).toHaveLength(59)
    expect(samples().slice(1).every(sample => sample.windowState === 'minimized')).toBe(true)
    expect(samples().at(-1)?.electronProcessCpu).toEqual({ method: 'cumulative', intervalMs: MINUTE_MS, windowCpuPct: 20, gpuCpuPct: 5 })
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
    platform.mockRestore()
  }
})

const processMetric = (type: ProcessMetric['type'], pid: number, creationTime: number, cumulativeCPUUsage: number | undefined,
  percentCPUUsage = 0): ProcessMetric => ({ pid, type, creationTime, cpu: { idleWakeupsPerSecond: 0, cumulativeCPUUsage, percentCPUUsage },
  memory: { workingSetSize: 1024, peakWorkingSetSize: 1024 } })

it('uses cumulative CPU over the measured interval without resetting the realtime metric reader', () => {
  let now = 0
  let processes = [processMetric('Tab', 1, 10, 2), processMetric('GPU', 2, 10, 0)]
  const readMetrics = vi.fn(() => processes)
  const load = electronLoad(readMetrics, () => now)
  expect(load.electronMetrics!().processCpu).toEqual({ method: 'cumulative', intervalMs: null, windowCpuPct: null, gpuCpuPct: null })
  load.appLoad!(8)
  expect(load.electronMetrics!().processCpu.intervalMs).toBeNull()
  now = 15_000
  processes = [processMetric('Tab', 1, 10, 8, 99), processMetric('GPU', 2, 10, 0, 7)]
  expect(load.appLoad!(8)?.cpuPercent).toBe(848)
  now = 30_000
  processes = [processMetric('Tab', 1, 10, 17), processMetric('GPU', 2, 10, 0)]
  expect(load.appLoad!(8)?.cpuPercent).toBe(0)
  now = 60_000
  processes = [processMetric('Tab', 1, 10, 32), processMetric('GPU', 2, 10, 0, 22)]
  load.appLoad!(8)
  expect(load.electronMetrics!()).toEqual({
    window: { cpuPct: 0, memoryMb: 1 }, gpu: { cpuPct: 176, memoryMb: 1 },
    processCpu: { method: 'cumulative', intervalMs: 60_000, windowCpuPct: 50, gpuCpuPct: 0 },
  })
  expect(readMetrics).toHaveBeenCalledTimes(4)
})

it.each([
  ['an intervening renderer', [processMetric('Tab', 3, 2, 2)]],
  ['a reused PID', [processMetric('Tab', 1, 11, 6)]],
  ['a missing cumulative counter', [processMetric('Tab', 1, 10, undefined)]],
  ['a regressed counter', [processMetric('Tab', 1, 10, 1)]],
  ['a changed process type', [processMetric('Utility', 1, 10, 6)]],
] as const)('does not report an interval containing %s', (_reason, middle) => {
  let now = 0
  let processes = [processMetric('Tab', 1, 10, 5), processMetric('GPU', 2, 10, 0)]
  const load = electronLoad(() => processes, () => now)
  load.appLoad!(4)
  load.electronMetrics!()
  now = 30_000
  processes = [...middle, processMetric('GPU', 2, 10, 5)]
  load.appLoad!(4)
  now = 60_000
  processes = [processMetric('Tab', 1, 10, 20), processMetric('GPU', 2, 10, 12)]
  load.appLoad!(4)
  expect(load.electronMetrics!().processCpu).toEqual({ method: 'cumulative', intervalMs: 60_000, windowCpuPct: null, gpuCpuPct: 20 })
  now = 120_000
  processes = [processMetric('Tab', 1, 10, 23), processMetric('GPU', 2, 10, 18)]
  load.appLoad!(4)
  expect(load.electronMetrics!().processCpu).toEqual({ method: 'cumulative', intervalMs: 60_000, windowCpuPct: 5, gpuCpuPct: 10 })
})

async function writeSensor(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, value + '\n')
  }
}

it('reads package sensors through hwmon links and falls back to a CPU thermal zone with its critical trip', async () => {
  const sys = await mkdtemp(join(tmpdir(), 'node-load-sys-'))
  const hwmon = join(sys, 'devices', 'coretemp')
  try {
    await writeSensor(hwmon, {
      name: 'coretemp',
      temp1_label: 'Package id 0', temp1_input: '99400', temp1_crit: '100000',
      temp2_label: 'Core 0', temp2_input: '105000', temp2_crit: '100000',
    })
    await writeSensor(sys, {
      'class/thermal/thermal_zone0/type': 'nvme', 'class/thermal/thermal_zone0/temp': '100000',
      'class/thermal/thermal_zone1/type': 'x86_pkg_temp', 'class/thermal/thermal_zone1/temp': '61500',
      'class/thermal/thermal_zone1/trip_point_0_type': 'passive', 'class/thermal/thermal_zone1/trip_point_0_temp': '80000',
      'class/thermal/thermal_zone1/trip_point_1_type': 'critical', 'class/thermal/thermal_zone1/trip_point_1_temp': '105000',
    })
    await mkdir(join(sys, 'class/hwmon'))
    await symlink(hwmon, join(sys, 'class/hwmon/hwmon0'), 'junction')
    expect(await readCpuTemperature(sys)).toEqual({ tempC: 99.4, tempCriticalC: 100 })
    await rm(hwmon, { recursive: true })
    expect(await readCpuTemperature(sys)).toEqual({ tempC: 61.5, tempCriticalC: 105 })
    await rm(join(sys, 'class/thermal/thermal_zone1/trip_point_1_temp'))
    expect(await readCpuTemperature(sys)).toEqual({ tempC: 61.5 })
  } finally {
    await rm(sys, { recursive: true, force: true })
  }
})

it.each(['linux', 'win32', 'darwin'] as const)('samples package temperature and applies the builder hold only on Linux (%s)', async operatingSystem => {
  const sys = await mkdtemp(join(tmpdir(), 'node-load-sys-'))
  const sensor = join(sys, 'class/hwmon/hwmon0')
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue(operatingSystem)
  vi.useFakeTimers({ now: 0, toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] })
  const ctx = new Context()
  const write = vi.fn()
  const tellOnce = vi.fn()
  const over = vi.fn()
  const publishVersion = vi.fn()
  try {
    ctx.provide('nodes', { self: () => ({ id: 'self', name: 'Workshop' }), publishVersion })
    ctx.provide('log', { write })
    ctx.provide('health', { tellOnce, over })
    ctx.provide('work', {
      getBuilderLimit: () => 2,
      builderSlots: () => builderCapacity(2, 1, 0, ctx.nodeLoad.pressure).limit,
      load: () => ({ agents: 0, reviews: 0, checks: 0, merges: 0, queued: 0 }),
    })
    await ctx.plugin(nodeLoad, { appLoad: undefined, sysRoot: sys })
    const samples = () => write.mock.calls.filter(([, event]) => event === 'node.load').map(([, , fields]) => fields.data)
    let minute = 0
    const nextSample = async () => {
      minute += 1
      await vi.advanceTimersByTimeAsync(minute * MINUTE_MS - Date.now())
      await vi.waitFor(() => expect(samples()).toHaveLength(minute))
      await vi.advanceTimersByTimeAsync(2000)
      return samples().at(-1)
    }

    expect(await nextSample()).not.toHaveProperty('tempC')
    await writeSensor(sensor, { name: 'k10temp', temp1_label: 'Tctl', temp1_input: '95000', temp1_crit: '100000' })
    const firstHot = await nextSample()
    expect(ctx.nodeLoad.read().latest?.limits?.builders).toBe(2)
    expect(tellOnce).not.toHaveBeenCalled()
    if (operatingSystem !== 'linux') {
      expect(firstHot).not.toHaveProperty('tempC')
      expect(await nextSample()).not.toHaveProperty('tempC')
      expect(publishVersion).not.toHaveBeenCalled()
      return
    }
    expect(firstHot).toMatchObject({ tempC: 95, tempCriticalC: 100 })
    await rm(join(sensor, 'temp1_input'))
    expect(await nextSample()).not.toHaveProperty('tempC')
    expect(ctx.nodeLoad.read().latest).not.toHaveProperty('tempC')
    await writeSensor(sensor, { temp1_input: '99000' })
    expect(await nextSample()).toMatchObject({ tempC: 99, tempCriticalC: 100 })
    expect(ctx.nodeLoad.read().latest?.limits?.builders).toBe(2)
    expect(await nextSample()).toMatchObject({ tempC: 99, tempCriticalC: 100 })
    expect(ctx.nodeLoad.read().latest).toMatchObject({ tempC: 99, tempCriticalC: 100, limits: { builders: 0 } })
    expect(tellOnce).toHaveBeenCalledExactlyOnceWith('pressure', 'temperature pressure', expect.stringContaining('Workshop is too hot'))
    expect(write).toHaveBeenCalledWith('info', 'pressure.held', { data: { reason: 'temperature pressure' } })
    expect(publishVersion).toHaveBeenCalledTimes(1)
    await rm(join(sensor, 'temp1_input'))
    expect(await nextSample()).not.toHaveProperty('tempC')
    expect(ctx.nodeLoad.read().latest?.limits?.builders).toBe(0)
    await writeSensor(sensor, { temp1_input: '94900' })
    expect(await nextSample()).toMatchObject({ tempC: 94.9, tempCriticalC: 100 })
    expect(ctx.nodeLoad.read().latest?.limits?.builders).toBe(2)
    expect(over).toHaveBeenCalledWith('pressure', 'temperature pressure')
    expect(publishVersion).toHaveBeenCalledTimes(2)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
    platform.mockRestore()
    await rm(sys, { recursive: true, force: true })
  }
})
