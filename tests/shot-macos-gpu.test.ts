import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { parseMacosGpuPercent, startMacosGpuSampling } = require('../scripts/shot-macos-gpu.cjs')
afterEach(() => vi.useRealTimers())

it.each([0, 37.5, 100])('accepts a single IOAccelerator percentage (%s)', value => {
  expect(parseMacosGpuPercent(`"PerformanceStatistics"={"Renderer Utilization %"=10,"Device Utilization %"=${value},"Other"=7}`))
    .toBe(value)
})

it.each([
  '"Renderer Utilization %"=35',
  '"Device Utilization %"=101',
  '"Device Utilization %"=-1',
  '"Device Utilization %"="37"',
  '"Device Utilization %"=42junk',
  '"Device Utilization %"=42 "unexpected"',
  '"Device Utilization %"=27,"Device Utilization %"=26',
  '"Device Utilization %"=27,"Device Utilization %"=',
  '"Device Utilization %"=27,"Device Utilization %"',
])('declines absent, invalid or ambiguous counters (%s)', output => {
  expect(parseMacosGpuPercent(output)).toBeNull()
})

it('takes three in-window probes and averages the valid readings including zero', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  const read = vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(null).mockResolvedValueOnce(60)
  const finish = startMacosGpuSampling(1000, { platform: 'darwin', read })
  await vi.advanceTimersByTimeAsync(249)
  expect(read).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(500)
  expect(read).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(251)
  expect(read).toHaveBeenCalledTimes(3)
  expect(finish()).toEqual({ count: 2, percent: 30 })
})

it('keeps the result null when probes fail or only one reading succeeds', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  const read = vi.fn().mockRejectedValueOnce(new Error('ioreg unavailable')).mockResolvedValueOnce(57).mockResolvedValueOnce(140)
  expect(startMacosGpuSampling(1000, { platform: 'linux', read })).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
  const finish = startMacosGpuSampling(1000, { platform: 'darwin', read })
  await vi.advanceTimersByTimeAsync(1000)
  expect(finish()).toEqual({ count: 1, percent: null })
})

it('cancels a pending probe and ignores a reply after the interval', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  let pending: AbortSignal | undefined
  const read = vi.fn((signal: AbortSignal) => new Promise(resolve => {
    pending = signal
    signal.addEventListener('abort', () => resolve(80), { once: true })
  }))
  const finish = startMacosGpuSampling(1000, { platform: 'darwin', read })
  await vi.advanceTimersByTimeAsync(1000)
  expect(read).toHaveBeenCalledTimes(1)
  expect(finish()).toEqual({ count: 0, percent: null })
  expect(pending?.aborted).toBe(true)
  await Promise.resolve()
  expect(finish()).toEqual({ count: 0, percent: null })
})

it('uses a bounded ioreg subprocess and returns only the aggregate', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  const execFile = vi.fn((_file: string, _args: string[], _options: unknown,
    done: (error: Error | null, result: { stdout: string }) => void) =>
    done(null, { stdout: '{"Device Utilization %"=42, "Unused"="private fixture"}' }))
  const module = { exports: { startMacosGpuSampling } }
  runInNewContext(await readFile(new URL('../scripts/shot-macos-gpu.cjs', import.meta.url), 'utf8'), {
    module, require: (name: string) => name === 'node:child_process' ? { execFile } : require(name),
    process: { platform: 'darwin' }, performance, setTimeout, clearTimeout, AbortController,
  })
  const finish = module.exports.startMacosGpuSampling(1000)
  await vi.advanceTimersByTimeAsync(1000)
  expect(execFile).toHaveBeenCalledTimes(3)
  expect(execFile).toHaveBeenCalledWith('/usr/sbin/ioreg', ['-r', '-d', '1', '-w0', '-c', 'IOAccelerator'],
    expect.objectContaining({ timeout: 200, maxBuffer: 512 * 1024, signal: expect.any(AbortSignal) }), expect.any(Function))
  expect(finish()).toEqual({ count: 3, percent: 42 })
})
