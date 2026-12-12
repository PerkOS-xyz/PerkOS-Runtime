import type { App } from 'electron'
import { NODE_LOAD_CPU_UNIT } from '../shared/logs'
import type { ElectronMetrics, SamplerOptions } from './plugins/node-load/sampler'

type ProcessKind = 'window' | 'gpu'
type ProcessCounter = { creationTime: number; cpuSeconds: number }
type ProcessCohort = Map<number, ProcessCounter> | null
type ProcessSample = { at: number; window: ProcessCohort; gpu: ProcessCohort }

function cpuDelta(before: ProcessCohort, after: ProcessCohort): number | null {
  if (!before || !after || before.size !== after.size) return null
  let seconds = 0
  for (const [pid, current] of after) {
    const previous = before.get(pid)
    if (!previous || previous.creationTime !== current.creationTime || previous.cpuSeconds > current.cpuSeconds) return null
    seconds += current.cpuSeconds - previous.cpuSeconds
  }
  return Number.isFinite(seconds) ? seconds : null
}

function cumulativeCpu(before: ProcessCohort, after: ProcessCohort, elapsedMs: number | null, stable: boolean): number | null {
  if (!stable || !after?.size || elapsedMs === null) return null
  const seconds = cpuDelta(before, after)
  if (seconds === null) return null
  const percent = seconds * 100_000 / elapsedMs
  return Number.isFinite(percent) ? percent : null
}

export function electronLoad(readMetrics: App['getAppMetrics'], now = () => performance.now()): SamplerOptions {
  let metrics: Pick<ElectronMetrics, ProcessKind> = {
    window: { cpuPct: 0, memoryMb: 0 },
    gpu: { cpuPct: 0, memoryMb: 0 },
  }
  let latest: ProcessSample | undefined
  let journalStart: ProcessSample | undefined
  let stable = { window: true, gpu: true }
  return {
    appLoad: cores => {
      let cpuPercent = 0
      let memoryBytes = 0
      const window = { cpuPct: 0, memoryMb: 0 }
      const gpu = { cpuPct: 0, memoryMb: 0 }
      const readings = readMetrics()
      const sample: ProcessSample = { at: now(), window: new Map(), gpu: new Map() }
      const coreCount = Math.max(1, cores)
      for (const metric of readings) {
        const cpuPct = metric.cpu.percentCPUUsage * coreCount
        cpuPercent += cpuPct
        memoryBytes += metric.memory.workingSetSize * 1024
        const kind = metric.type === 'Tab' ? 'window' : metric.type === 'GPU' ? 'gpu' : undefined
        if (kind === undefined) continue
        const totals = kind === 'window' ? window : gpu
        totals.cpuPct += cpuPct
        totals.memoryMb += metric.memory.workingSetSize / 1024
        const group = sample[kind]
        if (!group) continue
        const cpuSeconds = metric.cpu.cumulativeCPUUsage
        if (!Number.isSafeInteger(metric.pid) || metric.pid <= 0 || !Number.isFinite(metric.creationTime)
          || metric.creationTime <= 0 || cpuSeconds === undefined
          || !Number.isFinite(cpuSeconds) || cpuSeconds < 0 || group.has(metric.pid)) sample[kind] = null
        else group.set(metric.pid, { creationTime: metric.creationTime, cpuSeconds })
      }
      metrics = { window, gpu }
      if (latest && journalStart) {
        const advancing = sample.at > latest.at
        stable.window &&= advancing && cpuDelta(latest.window, sample.window) !== null
        stable.gpu &&= advancing && cpuDelta(latest.gpu, sample.gpu) !== null
      }
      latest = sample
      return { cpuPercent, memoryBytes, cpuUnit: NODE_LOAD_CPU_UNIT }
    },
    electronMetrics: () => {
      // Use the sampler's existing readings without resetting Electron's realtime CPU counters.
      const current = latest
      const before = journalStart
      const elapsed = current !== undefined && before !== undefined ? current.at - before.at : undefined
      const elapsedMs = elapsed !== undefined && Number.isFinite(elapsed) && elapsed > 0 ? elapsed : null
      const processCpu = {
        method: 'cumulative' as const,
        intervalMs: elapsedMs,
        windowCpuPct: cumulativeCpu(before?.window ?? null, current?.window ?? null, elapsedMs, stable.window),
        gpuCpuPct: cumulativeCpu(before?.gpu ?? null, current?.gpu ?? null, elapsedMs, stable.gpu),
      }
      journalStart = current
      stable = { window: true, gpu: true }
      return { ...metrics, processCpu }
    },
  }
}
