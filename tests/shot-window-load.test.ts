import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { runShot } from './shot-fixture'

const require = createRequire(import.meta.url)
const { summarizeSample } = require('../scripts/shot-window-load.cjs')
const metric = (pid: number, type: string, seconds: number) => ({ pid, type, cpu: { cumulativeCPUUsage: seconds } })
const visible = { visible: true, minimized: false, focused: true, visibility: 'visible', changes: 0, frames: 0 }
const hidden = { ...visible, visible: false, focused: false, visibility: 'hidden' }
const minimized = { ...hidden, visible: true, minimized: true }
const snapshot = (visibility = visible, end = false) => ({
  visibility, rendererPid: 2,
  metrics: [metric(1, 'Browser', end ? 7 : 6), metric(2, 'Tab', end ? 14.5 : 6), metric(3, 'GPU', end ? 1.5 : 1)],
  host: { cores: 10, total: end ? 100_000 : 0, idle: end ? 87_000 : 0 },
})

describe('window load samples', () => {
  it('reports processor use by process, excluding fixture CPU from the host contention estimate', () => {
    const result = summarizeSample({ expected: 'visible', activity: 'synthetic', begin: snapshot(),
      end: snapshot({ ...visible, frames: 600 }, true), nativeChanges: [], elapsedMs: 10_000 })
    expect(result).toMatchObject({
      cpuComparable: true, syntheticFrames: 600, appCpuPercentOfOneCore: 100, rendererCpuPercentOfOneCore: 85,
      gpuProcessCpuPercentOfOneCore: 5, gpuHardwareUtilizationPercent: null, hostBusyCpuPercent: 13, otherHostCpuPercent: 3,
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
    })
  })

  it('uses native visibility and keeps the report when a run is not comparable', async () => {
    const shot = await runShot({ view: 'home', comparison: { comparable: false, contention: 'full suite running' } })
    expect(shot.window).toMatchObject({ show: true, webPreferences: { offscreen: false, backgroundThrottling: true } })
    expect(shot.comparisons).toEqual([[expect.objectContaining({ seconds: 10, contention: 'full suite running', fixture: { view: 'home', width: 1280, height: 800, query: { shot: 'home', chat: 'open', team: 'closed' } } })]])
    expect(shot.exits).toEqual([2])
    expect(shot.profile).toEqual([['userData', '/tmp/fixture']])
    expect(shot.writes).toEqual([['fixture.json', expect.stringContaining('"cpuComparable": false')]])
    expect(shot.captured).toBe(0)
  })

  it('requires the launcher’s temporary profile before opening a comparison window', async () => {
    const shot = await runShot({ view: 'home', comparison: { comparable: true, skipProfile: true } })
    expect(shot.error).toContain('temporary profile')
    expect(shot.exits).toEqual([1])
    expect(shot.window).toBeUndefined()
    expect(shot.comparisons).toEqual([])
  })
})
