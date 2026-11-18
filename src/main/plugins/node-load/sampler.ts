import { execFile } from 'node:child_process'
import { cpus, freemem, loadavg, totalmem, type CpuInfo } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { NODE_LOAD_HISTORY_MS, NODE_LOAD_INTERVAL_MS, type NodeLoad, type NodeLoadSample, type CoreEvent } from '../../../shared/contract'
import type {} from '../../core/work'
import type { Handler } from '../../api'
import { nodeLoadEvents } from './events'

export type AppLoad = NonNullable<NodeLoadSample['app']>

declare module '@deepseek-ai/cordis' {
  interface Context {
    nodeLoad: NodeLoadSampler
  }
}

export function cpuBusy(previous: CpuInfo[], current: CpuInfo[]): number | undefined {
  if (previous.length !== current.length) return undefined
  let elapsed = 0
  let idle = 0
  for (const [index, { times }] of current.entries()) {
    const before = previous[index]!.times
    const idleDelta = times.idle - before.idle
    const busyDelta = times.user - before.user + times.nice - before.nice + times.sys - before.sys + times.irq - before.irq
    if (idleDelta < 0 || busyDelta < 0) return undefined
    idle += idleDelta
    elapsed += idleDelta + busyDelta
  }
  return elapsed > 0 ? 100 * (elapsed - idle) / elapsed : undefined
}

export class NodeLoadSampler extends Service {
  private previous = cpus()
  private readonly series: NodeLoadSample[] = []

  private memoryLevel: number | undefined
  private memoryReadAt = -Infinity
  private memoryReading = false

  private refreshMemory(now: number): void {
    if (process.platform !== 'darwin' || this.memoryReading || now - this.memoryReadAt < 10_000) return
    this.memoryReadAt = now
    this.memoryReading = true
    execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { timeout: 5000 }, (error, stdout) => {
      this.memoryReading = false
      const value = Number(stdout.trim())
      this.memoryLevel = !error && stdout.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined
    })
  }

  constructor(ctx: Context, options: { appLoad: (() => AppLoad) | undefined }) {
    super(ctx, 'nodeLoad')
    this.refreshMemory(Date.now())
    const timer = setInterval(() => {
      const current = cpus()
      const busy = cpuBusy(this.previous, current)
      this.previous = current
      if (busy === undefined) return
      const at = Date.now()
      this.refreshMemory(at)
      const total = totalmem()
      const free = freemem()
      const memoryFreePercent = process.platform === 'darwin' && this.memoryLevel !== undefined
        ? this.memoryLevel : total > 0 ? 100 * free / total : 0
      const [one = 0, five = 0, fifteen = 0] = loadavg()
      this.series.push({
        at, cpuBusy: busy, cores: current.length, loadAverage: [one, five, fifteen],
        memoryUsedBytes: total * (100 - memoryFreePercent) / 100, memoryFreePercent,
        ...(options.appLoad === undefined ? {} : { app: options.appLoad() }),
        work: ctx.get('work')?.load() ?? { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
      })
      this.trim(at)
    }, NODE_LOAD_INTERVAL_MS).unref()
    ctx.effect(() => () => clearInterval(timer))
  }

  stream(call: Handler, send: (event: CoreEvent) => void) {
    return nodeLoadEvents(this.ctx, this, call, send)
  }

  private trim(now: number): void {
    while (this.series.length && (
      this.series[0]!.at < now - NODE_LOAD_HISTORY_MS
      || this.series.length > NODE_LOAD_HISTORY_MS / NODE_LOAD_INTERVAL_MS + 1
    )) this.series.shift()
  }

  /** The whole window, or samples after the stream’s last timestamp. */
  read(since?: number): NodeLoad {
    this.trim(Date.now())
    const latest = this.series.at(-1) ?? null
    return { latest, series: since === undefined || (latest !== null && latest.at < since)
      ? this.series.slice()
      : this.series.filter(sample => sample.at > since) }
  }
}
