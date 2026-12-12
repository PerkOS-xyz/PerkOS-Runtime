import { Context } from '@deepseek-ai/cordis'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { freemem, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import type { CpuInfo } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { NODE_LOAD_INTERVAL_MS, type NodeLoadSample } from '../../../shared/contract'
import { cpuBusy, NodeLoadSampler, pressureOf, swapUsedPercent } from './sampler'
import { nodeLoadEvents } from './events'
import { checkLine } from '../../core/check-line'
import { Work } from '../../core/work'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  statfs: vi.fn(),
}))

const ticks = vi.hoisted(() => ({ at: 0 }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  freemem: () => 200,
  totalmem: () => 1000,
  loadavg: () => [0, 0, 0],
  cpus: () => [{ times: { user: ticks.at += 40, nice: 0, sys: 0, idle: ticks.at * 1.5, irq: 0 } }],
}))

const cpu = (user: number, idle: number, sys = 0): CpuInfo => ({
  model: 'Test', speed: 1, times: { user, idle, sys, nice: 0, irq: 0 },
})

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('calculates busy CPU from the aggregate deltas across cores', () => {
  const before = [cpu(10_000, 10_000), cpu(100, 900)]
  const after = [cpu(10_020, 10_070, 10), cpu(160, 940)]
  expect(cpuBusy(before, after)).toBe(45)
  expect(cpuBusy(before, before)).toBeUndefined()
  expect(cpuBusy(before, after.slice(0, 1))).toBeUndefined()
})

it('reads available disk space for the data volume and refreshes it every 30 seconds', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const ctx = new Context()
  const readDisk = vi.mocked(statfs).mockResolvedValueOnce({
    type: 0, bsize: 8192, frsize: 4096, blocks: 250e6, bfree: 150e6, bavail: 125e6, files: 0, ffree: 0,
  }).mockRejectedValueOnce(new Error('Volume unavailable'))
  await ctx.plugin(NodeLoadSampler, { dataDir: '/app-data', appLoad: undefined })
  try {
    await vi.advanceTimersByTimeAsync(28_000)
    expect(readDisk).toHaveBeenCalledExactlyOnceWith('/app-data')
    expect(ctx.nodeLoad.read().latest).toMatchObject({ diskFreeBytes: 125e6 * 4096, diskTotalBytes: 250e6 * 4096 })
    await vi.advanceTimersByTimeAsync(4000)
    expect(readDisk).toHaveBeenCalledTimes(2)
    expect(ctx.nodeLoad.read().latest?.diskFreeBytes).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('cleans immediately at the warning and holds merge checks only at the hard limit', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const folder = mkdtempSync(join(tmpdir(), 'perkos-disk-test-'))
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, folder)
  const ctx = new Context()
  const disk = (bavail: number) => ({ type: 0, bsize: 1e6, frsize: 1e6, blocks: 200_000, bfree: bavail, bavail, files: 0, ffree: 0 })
  vi.mocked(statfs).mockReset().mockResolvedValueOnce(disk(22_000)).mockResolvedValueOnce(disk(8_000))
    .mockRejectedValueOnce(new Error('Volume unavailable')).mockResolvedValue(disk(18_000))
  const tidyForDisk = vi.fn(async () => 0)
  const publishVersion = vi.fn()
  const mergeHold = vi.spyOn(checkLine, 'holdMergesForDisk')
  ctx.provide('nodes', { publishVersion })
  ctx.provide('work', {
    tidyForDisk, builderSlots: () => 1, getBuilderLimit: () => 'auto',
    load: () => ({ agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 }),
  })
  await ctx.plugin(NodeLoadSampler, { dataDir: folder, appLoad: undefined })
  try {
    await ctx.nodeLoad.diskReady
    expect(tidyForDisk).toHaveBeenCalledOnce()
    expect(ctx.nodeLoad.diskLow).toBe(true)
    expect(ctx.nodeLoad.diskHold).toBeUndefined()
    expect(mergeHold).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(30_000)
    expect(ctx.nodeLoad.diskHold).toContain('8.0 GB free (4.0%)')
    expect(mergeHold).toHaveBeenLastCalledWith(true)
    expect(publishVersion).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(30_000)
    expect(ctx.nodeLoad.diskHold).toContain('8.0 GB')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(ctx.nodeLoad.diskLow).toBe(true)
    expect(ctx.nodeLoad.diskHold).toBeUndefined()
    expect(mergeHold).toHaveBeenLastCalledWith(false)
    expect(publishVersion).toHaveBeenCalledTimes(2)
  } finally {
    await ctx.fiber.dispose()
    vi.mocked(statfs).mockReset()
    vi.unstubAllEnvs()
    rmSync(folder, { recursive: true, force: true })
  }
})

it('samples every two seconds, retains ten minutes, and clears its timer on disposal', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const ctx = new Context()
  const appLoad = vi.fn(() => ({ cpuPercent: 1, memoryBytes: 2000 }))
  const builderSlots = vi.fn(() => 3)
  const checkSlots = vi.spyOn(checkLine, 'slots').mockReturnValue(2)
  ctx.provide('work', {
    builderSlots, getBuilderLimit: () => 'auto', load: () => ({ agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 }),
  })
  await ctx.plugin(NodeLoadSampler, { appLoad })
  try {
    expect(ctx.nodeLoad.read()).toEqual({ latest: null, series: [] })
    vi.advanceTimersByTime(604_000)
    const { latest, series } = ctx.nodeLoad.read()
    expect(latest).toMatchObject({ at: 604_000, cpuBusy: 40, app: appLoad(), limits: { builders: 3, builderSetting: 'auto', checks: 2 } })
    expect(builderSlots).toHaveBeenLastCalledWith(1, latest?.loadAverage[0])
    expect(series[0]?.at).toBe(4000)
    expect(series.map(sample => sample.at)).not.toContain(2000)
    expect(series.at(-1)).toEqual(latest)
    expect(ctx.nodeLoad.read(602_000)).toEqual({ latest, memoryPressure: false, series: [latest] })
    builderSlots.mockReturnValue(0)
    checkSlots.mockReturnValue(1)
    vi.advanceTimersByTime(2000)
    expect(ctx.nodeLoad.read().latest?.limits).toEqual({ builders: 0, builderSetting: 'auto', checks: 1 })
  } finally {
    await ctx.fiber.dispose()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('sends load batches only while Nodes is open and keeps slow links independent', async () => {
  vi.useFakeTimers()
  const read = vi.fn(() => ({ latest: null, series: [] }))
  const ctx = new Context()
  ctx.provide('nodes', { onlineIds: () => ['studio'] })
  let reply: (value: unknown) => void = () => {}
  const call = vi.fn(() => new Promise(resolve => { reply = resolve }))
  const send = vi.fn()
  const stream = nodeLoadEvents(ctx, { read }, call, send)
  await vi.advanceTimersByTimeAsync(5000)
  expect(send).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
  stream.watch(true)
  stream.watch(true)
  await vi.advanceTimersByTimeAsync(1999)
  expect(send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local: read(), linked: {} })
  expect(call).toHaveBeenCalledExactlyOnceWith('studio', 'nodes.load', [])
  const remote = { latest: { at: 100 }, series: [{ at: 100 }] }
  reply(remote)
  await vi.advanceTimersByTimeAsync(2000)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local: read(), linked: { studio: remote } })
  expect(call).toHaveBeenLastCalledWith('studio', 'nodes.load', [100])
  stream.watch(false)
  reply({ latest: { at: 200 }, series: [{ at: 200 }] })
  await vi.advanceTimersByTimeAsync(6000)
  expect(send).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenCalledTimes(2)
  stream.watch(true)
  await ctx.fiber.dispose()
  await vi.advanceTimersByTimeAsync(6000)
  expect(send).toHaveBeenCalledTimes(2)
})

it('replays load history with an unchanged latest timestamp after an in-flight read settles', async () => {
  vi.useFakeTimers()
  const ctx = new Context()
  ctx.provide('nodes', { onlineIds: () => ['studio'] })
  const sample = (at: number): NodeLoadSample => ({
    at, cpuBusy: 30, loadAverage: [0, 0, 0], cores: 1, memoryUsedBytes: 200, memoryFreePercent: 80,
    work: { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
  })
  const latestLocal = sample(220)
  const local = { latest: latestLocal, series: [sample(20), latestLocal] }
  const latestRemote = sample(100)
  const initialRemote = { latest: latestRemote, series: [latestRemote] }
  const restoredRemote = { latest: latestRemote, series: [sample(40), latestRemote] }
  let reply!: (value: unknown) => void
  const outstanding = new Promise(resolve => { reply = resolve })
  const call = vi.fn().mockResolvedValue(restoredRemote)
    .mockResolvedValueOnce(initialRemote).mockReturnValueOnce(outstanding)
  const send = vi.fn()
  const read = vi.fn(() => local)
  const stream = nodeLoadEvents(ctx, { read }, call, send)

  try {
    stream.watch(true)
    await vi.advanceTimersByTimeAsync(NODE_LOAD_INTERVAL_MS)
    expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local, linked: { studio: initialRemote } })
    expect(call.mock.calls).toEqual([['studio', 'nodes.load', []], ['studio', 'nodes.load', [100]]])

    stream.refreshHistory()
    stream.refreshHistory()
    await vi.advanceTimersByTimeAsync(2 * NODE_LOAD_INTERVAL_MS)
    expect(read.mock.calls).toEqual([[undefined], [undefined], [220]])
    expect(call).toHaveBeenCalledTimes(2)

    reply({ latest: latestRemote, series: [] })
    await vi.advanceTimersByTimeAsync(NODE_LOAD_INTERVAL_MS)
    expect(call).toHaveBeenNthCalledWith(3, 'studio', 'nodes.load', [])
    await vi.advanceTimersByTimeAsync(NODE_LOAD_INTERVAL_MS)
    expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local, linked: { studio: restoredRemote } })
    expect(call).toHaveBeenNthCalledWith(4, 'studio', 'nodes.load', [100])

    const sent = send.mock.calls.length
    stream.dispose()
    await vi.advanceTimersByTimeAsync(3 * NODE_LOAD_INTERVAL_MS)
    expect(call).toHaveBeenCalledTimes(4)
    expect(send).toHaveBeenCalledTimes(sent)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reports an initially unavailable link once and refreshes that status on request', async () => {
  vi.useFakeTimers()
  const ctx = new Context()
  ctx.provide('nodes', { onlineIds: () => ['studio'] })
  const empty = { latest: null, series: [] }
  const call = vi.fn().mockRejectedValue(new Error('Timed out'))
  const send = vi.fn()
  const stream = nodeLoadEvents(ctx, { read: () => empty }, call, send)
  const linkNotices = () => send.mock.calls.map(([event]) => event.linked.studio).filter(value => value !== undefined)
  try {
    stream.watch(true)
    await vi.advanceTimersByTimeAsync(3 * NODE_LOAD_INTERVAL_MS)
    expect(linkNotices()).toEqual([empty])
    stream.refreshHistory()
    await vi.advanceTimersByTimeAsync(3 * NODE_LOAD_INTERVAL_MS)
    expect(linkNotices()).toEqual([empty, empty])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('clears an unanswered link and requests full history when it recovers', async () => {
  vi.useFakeTimers()
  const local = { latest: null, series: [] }
  const ctx = new Context()
  ctx.provide('nodes', { onlineIds: () => ['studio'] })
  const remote = { latest: { at: 100 }, series: [{ at: 100 }] }
  const call = vi.fn().mockResolvedValue(remote).mockResolvedValueOnce(remote).mockRejectedValueOnce(new Error('Timed out'))
  const send = vi.fn()
  const stream = nodeLoadEvents(ctx, { read: () => local }, call, send)
  try {
    stream.watch(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local, linked: { studio: remote } })
    expect(call).toHaveBeenLastCalledWith('studio', 'nodes.load', [100])
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local, linked: { studio: local } })
    expect(call).toHaveBeenLastCalledWith('studio', 'nodes.load', [])
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenLastCalledWith({ type: 'nodes/load', local, linked: { studio: remote } })
  } finally {
    await ctx.fiber.dispose()
  }
})

async function macSampler(output: string, fails = false) {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  vi.mocked(execFile).mockImplementation(((_file: unknown, _args: unknown, _options: unknown, callback: Function) => {
    queueMicrotask(() => callback(fails ? new Error('unavailable') : null, output))
  }) as typeof execFile)
  const ctx = new Context()
  await ctx.plugin(NodeLoadSampler, { appLoad: undefined })
  return ctx
}

it('reports macOS memory pressure and free pages separately', async () => {
  const ctx = await macSampler('58')
  try {
    await vi.advanceTimersByTimeAsync(2000)
    expect(ctx.nodeLoad.read().latest).toMatchObject({ memoryFreePercent: 58, memoryUsedBytes: totalmem() * 42 / 100, memoryFreeBytes: freemem() })
    expect(execFile).toHaveBeenCalledWith('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { timeout: 5000 }, expect.any(Function))
  } finally { await ctx.fiber.dispose() }
})

it('reads the macOS memory level at most once every 10 seconds', async () => {
  vi.mocked(execFile).mockClear()
  const ctx = await macSampler('58')
  try {
    await vi.advanceTimersByTimeAsync(30_000)
    expect(vi.mocked(execFile).mock.calls.filter(call => call[1]?.[1] === 'kern.memorystatus_level')).toHaveLength(4)
    expect(vi.mocked(execFile).mock.calls.filter(call => call[1]?.[1] === 'vm.swapusage')).toHaveLength(2)
    expect(ctx.nodeLoad.read().series).toHaveLength(15)
    expect(ctx.nodeLoad.read().series.every(sample => sample.memoryFreePercent === 58)).toBe(true)
  } finally { await ctx.fiber.dispose() }
})

it.each([['', true], ['invalid', false], ['101', false], ['-1', false], ['', false]])('falls back to free memory when the level cannot be read (%s, %s)', async (output, fails) => {
  const ctx = await macSampler(output, fails)
  try {
    await vi.advanceTimersByTimeAsync(2000)
    expect(ctx.nodeLoad.read().latest?.memoryFreePercent).toBe(100 * freemem() / totalmem())
  } finally { await ctx.fiber.dispose() }
})

it('parses swap from macOS and Linux and leaves absent swap undefined', () => {
  expect(swapUsedPercent('total = 20.00G used = 18.00G free = 2.00G (encrypted)', 'darwin')).toBe(90)
  expect(swapUsedPercent('total = 1024.00M used = 0.50G', 'darwin')).toBe(50)
  expect(swapUsedPercent('SwapTotal:       1000 kB\nSwapFree:         100 kB\n', 'linux')).toBe(90)
  expect(swapUsedPercent('SwapTotal: 0 kB\nSwapFree: 0 kB', 'linux')).toBeUndefined()
  expect(swapUsedPercent('total = 0.00M used = 0.00M', 'darwin')).toBeUndefined()
  expect(swapUsedPercent('', 'linux')).toBeUndefined()
  expect(swapUsedPercent('total = 10G', 'darwin')).toBeUndefined()
  expect(swapUsedPercent('', 'win32')).toBeUndefined()
})

it('requires full three-minute windows for pressure and recovery with strict bounds', () => {
  const samples = (memoryFreePercent: number, swap: number | undefined, start = 0) =>
    Array.from({ length: 91 }, (_, i) => ({
      at: start + i * 2000, cpuBusy: 0, cores: 1, loadAverage: [0, 0, 0] as [number, number, number],
      memoryUsedBytes: 0, memoryFreePercent, ...(swap === undefined ? {} : { swapUsedPercent: swap }),
      work: { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
    }))
  const high = samples(7, 0)
  expect(pressureOf(high.slice(0, -1))).toBe('none')
  expect(pressureOf(high)).toBe('high')
  expect(pressureOf(samples(12, 89))).toBe('none')
  expect(pressureOf(samples(8, 85))).toBe('none')
  expect(pressureOf(samples(16, 69).slice(0, -1), 'high')).toBe('high')
  expect(pressureOf(samples(16, 69), 'high')).toBe('none')
  expect(pressureOf(samples(15, 69), 'high')).toBe('high')
  expect(pressureOf(samples(16, 89), 'high')).toBe('none')
  expect(pressureOf(samples(7, undefined))).toBe('high')
  expect(pressureOf(samples(16, undefined), 'high')).toBe('none')
  expect(pressureOf([...high, ...samples(16, 69, 182000)])).toBe('none')
  expect(pressureOf([high[0]!, high.at(-1)!])).toBe('none')
})

it.each([
  { memory: 76, used: 8900, growth: 0, slots: 4 },
  { memory: 76, used: 0, growth: 128, slots: 4 },
  { memory: 7, used: 0, growth: 0, slots: 0, escalated: true },
  { memory: 12, used: 0, growth: 128, slots: 0, escalated: true },
  { memory: 12, used: 0, growth: 16, slots: 0 },
])('reports $slots builder slots at $memory% free with $used MiB swapped and $growth MiB growth per read', async ({ memory, used, growth, slots, escalated = false }) => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: unknown, done: Function) => {
    if (args.includes('kern.memorystatus_level')) done(null, String(memory))
    else if (args.includes('vm.swapusage')) {
      // Simulate macOS expanding its swap allocation while usage grows.
      const reads = Math.floor(Date.now() / 30_000)
      done(null, `total = ${used === 0 ? reads * 256 : 10000}M used = ${used + reads * growth}M`)
    } else done(null, '')
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
  const ctx = new Context()
  const publishVersion = vi.fn()
  ctx.provide('nodes', { self: () => ({ id: 'self', name: 'Studio' }), publishVersion })
  ctx.provide('work', Object.assign(Object.create(Work.prototype), {
    ctx, builderLimit: 4, mergeCheckStops: new Map(), peerMergeJobs: new Map(),
    getBuilderLimit: () => 4,
    load: () => ({ agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 }),
  }))
  await ctx.plugin(NodeLoadSampler, { appLoad: undefined })
  try {
    await vi.advanceTimersByTimeAsync(210_000)
    const { latest, memoryPressure } = ctx.nodeLoad.read()
    expect(latest).toMatchObject({ memoryFreePercent: memory, limits: { builders: slots } })
    if (used === 8900) expect(latest?.swapUsedPercent).toBe(89)
    expect(memoryPressure).toBe(escalated)
    expect(publishVersion).toHaveBeenCalledTimes(escalated ? 1 : 0)
  } finally { await ctx.fiber.dispose() }
})

it.each([['total = 10G used = 1G', 'swap 10% used'], ['', 'swap not measured']])('sweeps, holds, tells once with process names and resumes after recovery (%s)', async (swap, swapText) => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  let memory = '7'
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: unknown, done: Function) => {
    if (args.includes('kern.memorystatus_level')) done(null, memory)
    else if (args.includes('vm.swapusage')) done(null, swap)
    else done(null, '10 /bin/six\n80 /bin/first\n70 /bin/second\n60 /bin/third\n50 /bin/fourth\n40 /bin/fifth')
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
  const ctx = new Context()
  const entries: string[] = []
  const tellOnce = vi.fn(() => { entries.push('tell') })
  const over = vi.fn()
  const publishVersion = vi.fn()
  ctx.provide('nodes', { self: () => ({ id: 'self', name: 'Studio' }), publishVersion })
  ctx.provide('health', { tellOnce, over })
  ctx.provide('log', { write: (_level: string, event: string) => {
    if (event !== 'node.load') entries.push(event)
  } })
  const sweep = vi.fn((done: (n: number) => void) => {
    expect(ctx.nodeLoad.pressure).toBe(false)
    done(4)
  })
  ctx.on('node-load/sweep', sweep)
  await ctx.plugin(NodeLoadSampler, { appLoad: undefined })
  try {
    await vi.advanceTimersByTimeAsync(180000)
    expect(ctx.nodeLoad.pressure).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(ctx.nodeLoad.pressure).toBe(true)
    expect(ctx.nodeLoad.read().memoryPressure).toBe(true)
    expect(entries).toEqual(['pressure.high', 'pressure.sweep', 'pressure.held', 'tell', 'pressure.told'])
    expect(tellOnce).toHaveBeenCalledWith('pressure', 'memory pressure', `Studio is short of memory: 7% free, ${swapText}. The app stopped 4 leftover model servers and starts no new task there until it passes. Largest processes: first, second, third, fourth, fifth.`)
    await vi.advanceTimersByTimeAsync(600000)
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(tellOnce).toHaveBeenCalledTimes(1)
    memory = '20'
    await vi.advanceTimersByTimeAsync(180000)
    expect(ctx.nodeLoad.pressure).toBe(true)
    await vi.advanceTimersByTimeAsync(10000)
    expect(ctx.nodeLoad.pressure).toBe(false)
    expect(ctx.nodeLoad.read().memoryPressure).toBe(false)
    expect(over).toHaveBeenCalledWith('pressure', 'memory pressure')
    expect(entries.at(-1)).toBe('pressure.passed')
    expect(publishVersion).toHaveBeenCalledTimes(2)
  } finally { await ctx.fiber.dispose() }
})

it('closes a pressure notice from an earlier run after the first clean window', async () => {
  const ctx = await macSampler('20')
  const notices = new Set(['pressure:memory pressure'])
  const over = vi.fn((rule: string, cause: string) => { notices.delete(`${rule}:${cause}`) })
  const write = vi.fn()
  ctx.provide('health', { over })
  ctx.provide('log', { write })
  try {
    await vi.advanceTimersByTimeAsync(180000)
    expect(notices.size).toBe(1)
    expect(over).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(ctx.nodeLoad.pressure).toBe(false)
    expect(notices.size).toBe(0)
    expect(over).toHaveBeenCalledExactlyOnceWith('pressure', 'memory pressure')
    expect(write).toHaveBeenCalledExactlyOnceWith('info', 'pressure.passed', { data: { recoveredAfterRestart: true } })
    await vi.advanceTimersByTimeAsync(180000)
    expect(over).toHaveBeenCalledTimes(1)
  } finally { await ctx.fiber.dispose() }
})
