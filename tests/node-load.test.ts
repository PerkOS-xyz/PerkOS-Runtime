import { Context } from '@deepseek-ai/cordis'
import type { CpuInfo } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { cpuBusy, NodeLoadSampler } from '../src/main/core/node-load'
import { nodeLoadEvents } from '../src/main/node-load-events'

const ticks = vi.hoisted(() => ({ at: 0 }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  cpus: () => [{ times: { user: ticks.at += 40, nice: 0, sys: 0, idle: ticks.at * 1.5, irq: 0 } }],
}))

const cpu = (user: number, idle: number, sys = 0): CpuInfo => ({
  model: 'Test', speed: 1, times: { user, idle, sys, nice: 0, irq: 0 },
})

afterEach(() => vi.useRealTimers())

it('calculates busy CPU from the aggregate deltas across cores', () => {
  const before = [cpu(10_000, 10_000), cpu(100, 900)]
  const after = [cpu(10_020, 10_070, 10), cpu(160, 940)]
  expect(cpuBusy(before, after)).toBe(45)
  expect(cpuBusy(before, before)).toBeUndefined()
  expect(cpuBusy(before, after.slice(0, 1))).toBeUndefined()
})

it('samples every two seconds, retains ten minutes, and clears its timer on disposal', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const ctx = new Context()
  const appLoad = vi.fn(() => ({ cpuPercent: 1, memoryBytes: 2000 }))
  await ctx.plugin(NodeLoadSampler, { appLoad })
  try {
    expect(ctx.nodeLoad.read()).toEqual({ latest: null, series: [] })
    vi.advanceTimersByTime(604_000)
    const { latest, series } = ctx.nodeLoad.read()
    expect(latest).toMatchObject({ at: 604_000, cpuBusy: 40, app: appLoad() })
    expect(series[0]?.at).toBe(4000)
    expect(series.map(sample => sample.at)).not.toContain(2000)
    expect(series.at(-1)).toEqual(latest)
    expect(ctx.nodeLoad.read(602_000)).toEqual({ latest, series: [latest] })
  } finally {
    await ctx.fiber.dispose()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('sends load batches only while Nodes is open and keeps slow links independent', async () => {
  vi.useFakeTimers()
  const read = vi.fn(() => ({ latest: null, series: [] }))
  const ctx = { get: () => ({ read }), nodes: { onlineIds: () => ['studio'] } } as unknown as Context
  let reply: (value: unknown) => void = () => {}
  const call = vi.fn(() => new Promise(resolve => { reply = resolve }))
  const send = vi.fn()
  const stream = nodeLoadEvents(ctx, call, send)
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
})
