import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { pressureOf, swapUsedPercent } from './pressure'
import { execFile } from 'node:child_process'
import { cpus, freemem, loadavg, totalmem, type CpuInfo } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { NODE_LOAD_HISTORY_MS, NODE_LOAD_INTERVAL_MS, type NodeLoad, type NodeLoadSample, type CoreEvent } from '../../../shared/contract'
import type {} from '../../core/work'
import type {} from '../../core/health'
import type { Handler } from '../../api'
import { nodeLoadEvents } from './events'

export { pressureOf, swapUsedPercent } from './pressure'

export type AppLoad = NonNullable<NodeLoadSample['app']>

declare module '@deepseek-ai/cordis' {
  interface Events {
    'node-load/sweep'(done: (stopped: number) => void): void
  }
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

  pressure = false
  private pressureSettled = false
  private highAt = 0
  private swap: number | undefined
  private swapReadAt = -Infinity
  private swapReading = false

  private refreshSwap(now: number): void {
    if (this.swapReading || now - this.swapReadAt < 30_000) return
    this.swapReadAt = now
    this.swapReading = true
    const done = (source: string): void => {
      this.swap = swapUsedPercent(source, process.platform)
      this.swapReading = false
    }
    if (process.platform === 'darwin') {
      execFile('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { timeout: 5000 }, (error, stdout) => done(error ? '' : stdout))
    } else if (process.platform === 'linux') {
      void readFile('/proc/meminfo', 'utf8').then(done, () => done(''))
    } else done('')
  }

  private updatePressure(at: number): void {
    const high = pressureOf(this.series, this.pressure ? 'high' : 'none') === 'high'
    if (high === this.pressure) {
      // A persisted notice can outlive the process that observed the pressure.
      // Require the same clean window as recovery before closing it on startup.
      if (this.pressureSettled || high || pressureOf(this.series, 'high') !== 'none') return
      this.pressureSettled = true
      this.ctx.get('log')?.write('info', 'pressure.passed', { data: { recoveredAfterRestart: true } })
      this.ctx.get('health')?.over('pressure', 'memory pressure')
      return
    }
    this.pressureSettled = true
    const log = this.ctx.get('log')
    const sample = this.series.at(-1)!
    if (high) {
      log?.write('warn', 'pressure.high', { data: { memoryFreePercent: sample.memoryFreePercent, swapUsedPercent: sample.swapUsedPercent } })
      let stopped = 0
      try { this.ctx.emit('node-load/sweep', count => { stopped += count }) }
      catch (error) { log?.write('warn', 'pressure.sweep_failed', { msg: String(error) }) }
      log?.write('info', 'pressure.sweep', { data: { stopped } })
      this.pressure = true
      this.highAt = at
      log?.write('info', 'pressure.held')
      const computer = this.ctx.nodes.self()
      const swapText = sample.swapUsedPercent === undefined ? 'swap not measured' : `swap ${Math.round(sample.swapUsedPercent)}% used`
      const text = `${computer.name} is short of memory: ${Math.round(sample.memoryFreePercent)}% free, ${swapText}. The app stopped ${stopped} leftover model servers and starts no new task there until it passes.`
      const command = process.platform === 'win32' ? 'powershell.exe' : '/bin/ps'
      const args = process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 | ForEach-Object { Write-Output ($_.WorkingSet64.ToString() + ' ' + $_.ProcessName) }"]
        : ['-axo', 'rss=,comm=']
      execFile(command, args, { timeout: 5000 }, (error, stdout) => {
        const names = error ? [] : stdout.split('\n').flatMap(line => {
          const match = /^\s*(\d+)\s+(.+)$/.exec(line)
          return match ? [{ rss: Number(match[1]), name: basename(match[2]!.trim()) }] : []
        }).sort((a, b) => b.rss - a.rss).slice(0, 5).map(row => row.name)
        if (this.pressure) {
          this.ctx.get('health')?.tellOnce('pressure', 'memory pressure', text + (names.length ? ` Largest processes: ${names.join(', ')}.` : ''))
          log?.write('info', 'pressure.told', { data: { names } })
        }
      })
    } else {
      log?.write('info', 'pressure.passed', { data: { durationMs: at - this.highAt } })
      this.pressure = false
      this.ctx.get('health')?.over('pressure', 'memory pressure')
    }
    this.ctx.nodes.publishVersion()
  }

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
    this.refreshSwap(Date.now())
    const timer = setInterval(() => {
      const current = cpus()
      const busy = cpuBusy(this.previous, current)
      this.previous = current
      if (busy === undefined) return
      const at = Date.now()
      this.refreshMemory(at)
      this.refreshSwap(at)
      const total = totalmem()
      const free = freemem()
      const memoryFreePercent = process.platform === 'darwin' && this.memoryLevel !== undefined
        ? this.memoryLevel : total > 0 ? 100 * free / total : 0
      const [one = 0, five = 0, fifteen = 0] = loadavg()
      this.series.push({
        at, cpuBusy: busy, cores: current.length, loadAverage: [one, five, fifteen],
        ...(this.swap === undefined ? {} : { swapUsedPercent: this.swap }),
        memoryUsedBytes: total * (100 - memoryFreePercent) / 100, memoryFreePercent,
        ...(options.appLoad === undefined ? {} : { app: options.appLoad() }),
        work: ctx.get('work')?.load() ?? { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
      })
      this.trim(at)
      this.updatePressure(at)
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
