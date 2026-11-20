import type { App } from 'electron'
import { NODE_LOAD_CPU_UNIT } from '../shared/logs'
import type { ElectronMetrics, SamplerOptions } from './plugins/node-load/sampler'

export function electronLoad(readMetrics: App['getAppMetrics']): SamplerOptions {
  let metrics: ElectronMetrics = {
    window: { cpuPct: 0, memoryMb: 0 },
    gpu: { cpuPct: 0, memoryMb: 0 },
  }
  return {
    appLoad: cores => {
      let cpuPercent = 0
      let memoryBytes = 0
      const window = { cpuPct: 0, memoryMb: 0 }
      const gpu = { cpuPct: 0, memoryMb: 0 }
      const coreCount = Math.max(1, cores)
      for (const metric of readMetrics()) {
        const cpuPct = metric.cpu.percentCPUUsage * coreCount
        cpuPercent += cpuPct
        memoryBytes += metric.memory.workingSetSize * 1024
        const target = metric.type === 'Tab' ? window : metric.type === 'GPU' ? gpu : undefined
        if (target !== undefined) {
          target.cpuPct += cpuPct
          target.memoryMb += metric.memory.workingSetSize / 1024
        }
      }
      metrics = { window, gpu }
      return { cpuPercent, memoryBytes, cpuUnit: NODE_LOAD_CPU_UNIT }
    },
    electronMetrics: () => metrics,
  }
}
