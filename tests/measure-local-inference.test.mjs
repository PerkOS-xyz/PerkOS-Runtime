import { afterEach, expect, it, vi } from 'vitest'
import { darwinProcessSample, linuxProcessSample, startProcessMonitor } from '../scripts/measure-process.mjs'

afterEach(() => vi.useRealTimers())

it('reads macOS CPU time and RSS and withholds CPU for a process started too recently', () => {
  const start = 'Fri Dec  4 19:05:50 2026'
  expect(darwinProcessSample(start + '  00:01  0:00.06  4096')).toEqual({
    identity: start, cpuMs: null, rssKiB: 4096,
  })
  expect(darwinProcessSample(start + '  00:02  0:00.06  4096')).toEqual({
    identity: start, cpuMs: 60, rssKiB: 4096,
  })
  expect(darwinProcessSample(start + '  2-03:04:05  125:34.56  4096')?.cpuMs).toBe(7534560)
  expect(darwinProcessSample('')).toBeNull()
})

it('reads Linux process ticks and pages without reading time from its children', () => {
  const stat = '42 (synthetic child ) name) S 1 2 3 4 5 6 7 8 9 10 11 12 900 1000 15 16 17 18 12345 20 21'
  expect(linuxProcessSample(stat, '42', 100, 16384)).toEqual({
    identity: '12345', cpuMs: 230, rssKiB: 336,
  })
  expect(linuxProcessSample(stat, '24', 100, 16384)).toBeNull()
  expect(linuxProcessSample(stat.replace(') S ', ') Z '), '42', 100, 16384)).toBeNull()
  expect(linuxProcessSample(stat.replace('10 11 12', '10 -11 12'), '42', 100, 16384)?.cpuMs).toBeNull()
})

function samplingSource(rows) {
  const sample = vi.fn(async () => {
    expect(rows.length).toBeGreaterThan(0)
    return rows.shift()
  })
  return { sample, close: vi.fn(async () => {}) }
}
const sample = (cpuMs, rssKiB, identity = 'same-process') => ({ identity, cpuMs, rssKiB })

it('ends CPU at the last RSS reading and keeps peak RSS from within the interval', async () => {
  vi.useFakeTimers()
  const source = samplingSource([sample(210, 1000), sample(250, 3000), sample(290, 1500)])
  const finish = await startProcessMonitor('42', source)
  await vi.advanceTimersByTimeAsync(200)
  await expect(finish()).resolves.toEqual({
    processRssKiB: { before: 1000, peakObserved: 3000 }, processCpuTimeMs: 80,
  })
  expect(source.sample).toHaveBeenCalledTimes(3)
  expect(source.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(400)
  expect(source.sample).toHaveBeenCalledTimes(3)
})

it('can measure zero CPU', async () => {
  const source = samplingSource([sample(140, 2000), sample(140, 2000)])
  const finish = await startProcessMonitor('42', source)
  expect((await finish()).processCpuTimeMs).toBe(0)
})

it.each([
  ['a missing process', null, 1000],
  ['a reused PID', sample(350, 17000, 'different-process'), 1000],
  ['a declining counter', sample(190, 3000), 3000],
  ['an unreadable CPU counter', sample(null, 3000), 3000],
])('withholds CPU for %s', async (_reason, changed, peakObserved) => {
  const source = samplingSource([sample(200, 1000), changed])
  const finish = await startProcessMonitor('42', source)
  await expect(finish()).resolves.toEqual({
    processRssKiB: { before: 1000, peakObserved }, processCpuTimeMs: null,
  })
})

it('does not treat a later reading as a substitute for an unavailable baseline', async () => {
  const source = samplingSource([null, sample(200, 3000)])
  const finish = await startProcessMonitor('42', source)
  await expect(finish()).resolves.toEqual({
    processRssKiB: { before: null, peakObserved: 3000 }, processCpuTimeMs: null,
  })
})

it('preserves unknown CPU after an interrupted intermediate reading', async () => {
  vi.useFakeTimers()
  const source = samplingSource([sample(200, 1000), null, sample(350, 2000)])
  const finish = await startProcessMonitor('42', source)
  await vi.advanceTimersByTimeAsync(200)
  expect((await finish()).processCpuTimeMs).toBeNull()
})
