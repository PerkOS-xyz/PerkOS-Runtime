import type { App } from 'electron'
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
      for (const metric of readMetrics()) {
        cpuPercent += metric.cpu.percentCPUUsage
        memoryBytes += metric.memory.workingSetSize * 1024
        const target = metric.type === 'Tab' ? window : metric.type === 'GPU' ? gpu : undefined
        if (target !== undefined) {
          target.cpuPct += metric.cpu.percentCPUUsage * Math.max(1, cores)
          target.memoryMb += metric.memory.workingSetSize / 1024
        }
      }
      metrics = { window, gpu }
      return { cpuPercent, memoryBytes }
    },
    electronMetrics: () => metrics,
  }
}
