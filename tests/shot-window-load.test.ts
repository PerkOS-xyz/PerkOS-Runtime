import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { runShot } from './shot-fixture'

const require = createRequire(import.meta.url)
const { summarizeSample } = require('../scripts/shot-window-load.cjs')
const metric = (pid: number, type: string, seconds: number, workingSetSize?: number) => ({
  pid, type, cpu: { cumulativeCPUUsage: seconds }, ...(workingSetSize === undefined ? {} : { memory: { workingSetSize } }),
})
const visible = { visible: true, minimized: false, nativeFocused: true, focused: true, visibility: 'visible', changes: 0, frames: 0 }
const hidden = { ...visible, visible: false, nativeFocused: false, focused: false, visibility: 'hidden' }
const minimized = { ...hidden, visible: true, minimized: true }
const snapshot = (visibility = visible, end = false) => ({
  visibility, rendererPid: 2,
  metrics: [metric(1, 'Browser', end ? 7 : 6, 10_000), metric(2, 'Tab', end ? 14.5 : 6, end ? 14_000 : 13_000),
    metric(3, 'GPU', end ? 1.5 : 1, 3000)],
  host: { cores: 10, total: end ? 100_000 : 0, idle: end ? 87_000 : 0, freeMemoryKiB: end ? 99_000 : 100_000 },
})

describe('window load samples', () => {
  it('reports processor use by process, excluding fixture CPU from the host contention estimate', () => {
    const result = summarizeSample({ expected: 'visible', activity: 'synthetic', begin: snapshot(),
      end: snapshot({ ...visible, frames: 600 }, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({
      cpuComparable: true, syntheticFrames: 600, appCpuPercentOfOneCore: 100, rendererCpuPercentOfOneCore: 85,
      gpuProcessCpuPercentOfOneCore: 5, gpuHardwareUtilizationPercent: null, hostBusyCpuPercent: 13, otherHostCpuPercent: 3,
      memoryKiB: { application: { start: 26_000, end: 27_000 }, renderer: { start: 13_000, end: 14_000 },
        gpuProcess: { start: 3000, end: 3000 }, hostFree: { start: 100_000, end: 99_000 } },
    })
  })

  it.each([['hidden', hidden], ['minimized', minimized]])('accepts a stable native and document state for %s', (expected, visibility) => {
    const result = summarizeSample({ expected, activity: 'synthetic', begin: snapshot(visibility),
      end: snapshot(visibility, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({ cpuComparable: true, documentVisibilityMatchedState: true, syntheticFrames: 0 })
  })

  it('reports when the DOM stays visible while the native window is minimized', () => {
    const start = { ...minimized, visibility: 'visible' }
    const result = summarizeSample({ expected: 'minimized', activity: 'synthetic', begin: snapshot(start),
      end: snapshot({ ...start, frames: 60 }, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({ cpuComparable: true, documentVisibilityMatchedState: false, syntheticFrames: 60 })
  })

  it.each([
    { nativeFocused: false, focused: false, visibility: 'visible' },
    { nativeFocused: false, focused: true, visibility: 'visible' },
    { nativeFocused: true, focused: false, visibility: 'visible' },
    { nativeFocused: true, focused: true, visibility: 'hidden' },
  ])('rejects a stable foreground sample without both focus signals and visible content (%j)', focus => {
    const state = { ...visible, ...focus }
    const result = summarizeSample({ expected: 'visible', activity: 'synthetic', begin: snapshot(state),
      end: snapshot({ ...state, frames: 600 }, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({
      cpuComparable: false, documentVisibilityMatchedState: focus.visibility === 'visible',
      invalid: ['Visible window and document focus could not be confirmed.'],
    })
  })

  it('checks focus at the end of a visible sample even with no native event', () => {
    const result = summarizeSample({ expected: 'visible', activity: 'idle', begin: snapshot(),
      end: snapshot({ ...visible, nativeFocused: false }, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({
      cpuComparable: false, invalid: ['Visible window and document focus could not be confirmed.'],
    })
  })

  it('rejects unattended samples when the host shows excessive other CPU use', () => {
    const end = snapshot(visible, true)
    end.host.idle = 70_000
    const result = summarizeSample({ expected: 'visible', activity: 'idle', begin: snapshot(), end, nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({ cpuComparable: false, otherHostCpuPercent: 20, invalid: ['Other host CPU reached the contention limit.'] })
  })

  it('marks a known competing suite and a visibility change without discarding the numbers', () => {
    const result = summarizeSample({ expected: 'visible', activity: 'idle', begin: snapshot(),
      end: snapshot({ ...visible, changes: 2 }, true), nativeChanges: ['blur', 'focus'], elapsedMs: 10_000, contention: 'full suite running' })
    expect(result).toMatchObject({ cpuComparable: false, rendererCpuPercentOfOneCore: 85,
      invalid: ['full suite running', 'Window state did not stay as requested.'] })
  })

  it('does not turn a missing GPU process or a replaced renderer into zero CPU', () => {
    const begin = snapshot()
    const end = snapshot(visible, true)
    begin.metrics.pop()
    end.metrics.pop()
    end.rendererPid = 4
    end.metrics[1] = metric(4, 'Tab', 2)
    const result = summarizeSample({ expected: 'visible', activity: 'idle', begin, end, nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({
      cpuComparable: false, rendererCpuPercentOfOneCore: null, gpuProcessCpuPercentOfOneCore: null, gpuHardwareUtilizationPercent: null,
      memoryKiB: { application: { start: 23_000, end: null }, renderer: { start: 13_000, end: null }, gpuProcess: { start: null, end: null } },
    })
  })

  it('uses native visibility and keeps the report when a run is not comparable', async () => {
    const shot = await runShot({ view: 'home', comparison: { comparable: false, contention: 'full suite running' } })
    expect(shot.window).toMatchObject({ show: true, webPreferences: { offscreen: false, backgroundThrottling: true } })
    expect(shot.comparisons).toEqual([[expect.objectContaining({ seconds: 10, contention: 'full suite running', sampleMacosGpu: false, fixture: { view: 'home', width: 1280, height: 800, query: { shot: 'home', chat: 'open', team: 'closed' } } })]])
    expect(shot.exits).toEqual([2])
    expect(shot.profile).toEqual([['userData', '/tmp/fixture']])
    expect(shot.writes).toEqual([['fixture.json', expect.stringContaining('"cpuComparable": false')]])
    expect(shot.captured).toBe(0)
  })

  it('passes the GPU flag from the window comparison command to the benchmark', async () => {
    const beforeLaunch = { cpuComparable: false, hostBusyCpuPercent: 14.5 }
    const shot = await runShot({ view: 'home', comparison: { comparable: true, sampleMacosGpu: true, beforeLaunch } })
    expect(shot.comparisons).toEqual([[expect.objectContaining({ sampleMacosGpu: true, seconds: 10, beforeLaunch })]])
    expect(shot.exits).toEqual([0])
  })

  it('samples GPU within each phase when opted in and preserves the default CPU-only report', async () => {
    let now = 0
    let state = 'visible'
    const startMacosGpuSampling = vi.fn((durationMs: number) => {
      const start = now
      return () => {
        expect(now - start).toBe(durationMs)
        return { count: 2, percent: 37.5 }
      }
    })
    const modules: Record<string, unknown> = {
      'node:child_process': { execFileSync: () => '' },
      'node:fs': { readdirSync: () => [] },
      'node:os': { cpus: () => [{ times: { user: now / 100, idle: now } }], freemem: () => 16 * 1024 ** 2, totalmem: () => 32 * 1024 ** 2, release: () => 'synthetic' },
      'node:timers/promises': { setTimeout: async (ms: number) => { now += ms } },
      './shot-macos-gpu.cjs': { startMacosGpuSampling },
    }
    const module = { exports: {
      compareWindowLoad: async (_options: unknown): Promise<unknown> => undefined,
      sampleBeforeLaunch: async (_options: unknown): Promise<unknown> => undefined,
    } }
    runInNewContext(await readFile(new URL('../scripts/shot-window-load.cjs', import.meta.url), 'utf8'), {
      module, require: (name: string) => modules[name] ?? require(name),
      process: { platform: 'darwin', versions: {} }, performance: { now: () => now },
    })
    const window = {
      webContents: { getOSProcessId: () => 2, executeJavaScript: async () => ({
        frames: now, changes: 0, visibility: state === 'visible' ? 'visible' : 'hidden', focused: state === 'visible',
      }) },
      isVisible: () => state === 'visible', isMinimized: () => state === 'minimized', isFocused: () => state === 'visible',
      show: () => { state = 'visible' }, restore: () => { state = 'visible' },
      minimize: () => { state = 'minimized' }, hide: () => { state = 'hidden' },
      focus: () => {}, on: () => {}, removeListener: () => {},
    }
    const app = { focus: () => {}, getAppMetrics: () => [metric(2, 'Tab', now / 100_000), metric(3, 'GPU', now / 200_000)] }
    const options = { window, app, seconds: 10, fixture: {} }
    const original = await module.exports.compareWindowLoad(options)
    expect(original).toMatchObject({ samples: [
      { start: { nativeFocused: true }, end: { nativeFocused: true } },
      { start: { nativeFocused: false }, end: { nativeFocused: false } },
      { start: { nativeFocused: false }, end: { nativeFocused: false } },
      { start: { nativeFocused: true }, end: { nativeFocused: true } },
      { start: { nativeFocused: false }, end: { nativeFocused: false } },
      { start: { nativeFocused: false }, end: { nativeFocused: false } },
    ] })
    expect(startMacosGpuSampling).not.toHaveBeenCalled()
    expect(original).toMatchObject({ cpuComparable: true, gpuHardwareMetric: 'unavailable',
      samples: Array(6).fill(expect.objectContaining({ gpuHardwareUtilizationPercent: null, gpuProcessCpuPercentOfOneCore: 0.5 })),
    })
    const sampled = await module.exports.compareWindowLoad({ ...options, sampleMacosGpu: true })
    expect(startMacosGpuSampling.mock.calls).toEqual(Array(6).fill([10_000]))
    expect(sampled).toMatchObject({ cpuComparable: true, gpuHardwareMetric: 'macos-system-ioaccelerator-device-utilization',
      samples: Array(6).fill(expect.objectContaining({ gpuHardwareUtilizationPercent: 37.5, gpuHardwareReadingCount: 2,
        gpuProcessCpuPercentOfOneCore: 0.5 })),
    })
    const baseline = await module.exports.sampleBeforeLaunch({ seconds: 10, sampleMacosGpu: true })
    expect(baseline).toMatchObject({ cpuComparable: true, elapsedMs: 10_000, hostBusyCpuPercent: 0.99,
      hostTotalMemoryKiB: 32_768, hostFreeMemoryKiB: { start: 16_384, end: 16_384 },
      gpuHardwareUtilizationPercent: 37.5, gpuHardwareReadingCount: 2,
    })
    expect(await module.exports.compareWindowLoad({ ...options, beforeLaunch: baseline })).toMatchObject({ beforeLaunch: baseline })
  })

  it('requires the launcher’s temporary profile before opening a comparison window', async () => {
    const shot = await runShot({ view: 'home', comparison: { comparable: true, skipProfile: true } })
    expect(shot.error).toContain('temporary profile')
    expect(shot.exits).toEqual([1])
    expect(shot.window).toBeUndefined()
    expect(shot.comparisons).toEqual([])
  })
})
