import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { NodeLoadSampler, type AppLoad } from '../src/main/core/node-load'

// The desktop benchmark includes Electron metrics and sysctl child CPU.
// Run node scripts/measure-node-load.cjs --electron for that acceptance check.
it('uses under 1% process CPU for OS sampling with Node stand-in app metrics', async () => {
  const sampleCount = 16
  const ctx = new Context()
  let resolveSamples!: () => void
  let timeout!: ReturnType<typeof setTimeout>
  const collected = new Promise<void>((resolve, reject) => {
    resolveSamples = resolve
    timeout = setTimeout(() => reject(new Error('Sampler did not collect 16 samples in 40 seconds')), 40_000)
  })
  let samples = 0
  const appLoad = (): AppLoad => {
    const memoryBytes = process.memoryUsage.rss()
    if (++samples === sampleCount) resolveSamples()
    return { cpuPercent: 0, memoryBytes }
  }

  const start = process.hrtime.bigint()
  const baseline = process.cpuUsage()
  try {
    await ctx.plugin(NodeLoadSampler, { appLoad })
    await collected
    const cpu = process.cpuUsage(baseline)
    const elapsedMicroseconds = Number(process.hrtime.bigint() - start) / 1_000
    const cpuPercent = 100 * (cpu.user + cpu.system) / elapsedMicroseconds
    expect(ctx.nodeLoad.read().series).toHaveLength(sampleCount)
    console.info(`Idle node sampler process CPU: ${cpuPercent.toFixed(3)}% over ${(elapsedMicroseconds / 1_000_000).toFixed(1)}s`)
    expect(cpuPercent).toBeLessThan(1)
  } finally {
    clearTimeout(timeout)
    await ctx.fiber.dispose()
  }
}, 45_000)
