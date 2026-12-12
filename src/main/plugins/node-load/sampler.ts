import { readFile, statfs } from 'node:fs/promises'
import { basename } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { reviewHold } from '../../../shared/review-limit'
import { diskFreeLine, diskLevel } from '../../../shared/computer-watch'
import { waitingFor } from '../../../shared/tasks'
import { checkLine } from '../../core/check-line'
import { cliProcessCounts, MINUTE_MS } from '../../core/perf'
import { readDiskUsage, sweepMergeTemps } from '../../core/run-temp'
import type {} from '../../core/db'
import type {} from '../../core/projects'
import { pressureOf, readSwap } from './pressure'
import { execFile } from 'node:child_process'
import { cpus, freemem, loadavg, totalmem, type CpuInfo } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { NODE_LOAD_HISTORY_MS, NODE_LOAD_INTERVAL_MS, type NodeDiskReading, type NodeLoad, type NodeLoadSample, type CoreEvent } from '../../../shared/contract'
import type {} from '../../core/work'
import type {} from '../../core/health'
import type { Handler } from '../../api'
import { nodeLoadEvents } from './events'
import { isHot, readCpuTemperature, type Temperature } from './temperature'
import { NODE_LOAD_CPU_UNIT } from '../../../shared/logs'

export { pressureOf, swapUsedPercent } from './pressure'

const SWAP_READ_INTERVAL = 30_000
const SWAP_MAX_AGE = SWAP_READ_INTERVAL + 10_000
const SWAP_GROWTH_BYTES_PER_MINUTE = 128 * 1024 ** 2
const DISK_READ_INTERVAL = 30_000
const DISK_USAGE_INTERVAL = 5 * MINUTE_MS

export type AppLoad = NonNullable<NodeLoadSample['app']>
/** Electron process metrics, with CPU expressed as a percentage of one core. */
export type ElectronMetrics = Record<'window' | 'gpu', { cpuPct: number; memoryMb: number }> & {
  processCpu: { method: 'cumulative'; intervalMs: number | null; windowCpuPct: number | null; gpuCpuPct: number | null }
}
export type RuntimeWindowState = 'visible' | 'minimized' | 'hidden' | 'no-window'
export interface SamplerOptions {
  dataDir?: string
  appLoad: ((cores: number) => AppLoad) | undefined
  electronMetrics?: (() => ElectronMetrics) | undefined
  windowState?: (() => RuntimeWindowState) | undefined
  sysRoot?: string
}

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

  private memoryPressure = false
  private temperature: Temperature | undefined
  private lastTemperatureHot = false
  private thermalHighAt: number | undefined
  private thermalSettled = false

  get thermalPressure(): boolean { return this.thermalHighAt !== undefined }
  get pressure(): boolean { return this.memoryPressure || this.thermalPressure }

  private pressureSettled = false
  private highAt = 0
  private swap: (NonNullable<ReturnType<typeof readSwap>> & { at: number; growing: boolean }) | undefined
  private readonly growingSwap = new WeakSet<NodeLoadSample>()
  private swapReadAt = -Infinity
  private swapReading = false

  private refreshSwap(now: number): void {
    if (this.swapReading || now - this.swapReadAt < SWAP_READ_INTERVAL) return
    this.swapReadAt = now
    this.swapReading = true
    const done = (source: string): void => {
      const reading = readSwap(source, process.platform)
      const previous = this.swap
      const elapsed = previous === undefined ? Infinity : now - previous.at
      this.swap = reading === undefined ? undefined : {
        ...reading,
        at: now,
        growing: previous !== undefined && elapsed > 0 && elapsed <= SWAP_MAX_AGE
          && (reading.usedBytes - previous.usedBytes) * MINUTE_MS >= SWAP_GROWTH_BYTES_PER_MINUTE * elapsed,
      }
      this.swapReading = false
    }
    if (process.platform === 'darwin') {
      execFile('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { timeout: 5000 }, (error, stdout) => done(error ? '' : stdout))
    } else if (process.platform === 'linux') {
      void readFile('/proc/meminfo', 'utf8').then(done, () => done(''))
    } else done('')
  }

  private updatePressure(at: number): void {
    const high = pressureOf(this.series, this.memoryPressure ? 'high' : 'none', this.growingSwap) === 'high'
    if (high === this.memoryPressure) {
      // A persisted notice can outlive the process that observed the pressure.
      // Require the same clean window as recovery before closing it on startup.
      if (this.pressureSettled || high || pressureOf(this.series, 'high', this.growingSwap) !== 'none') return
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
      this.memoryPressure = true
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
        if (this.memoryPressure) {
          this.ctx.get('health')?.tellOnce('pressure', 'memory pressure', text + (names.length ? ` Largest processes: ${names.join(', ')}.` : ''))
          log?.write('info', 'pressure.told', { data: { names } })
        }
      })
    } else {
      log?.write('info', 'pressure.passed', { data: { durationMs: at - this.highAt } })
      this.memoryPressure = false
      this.ctx.get('health')?.over('pressure', 'memory pressure')
    }
    this.ctx.nodes.publishVersion()
  }

  private updateTemperature(reading: Temperature | undefined): void {
    this.temperature = reading
    const hot = reading !== undefined && isHot(reading)
    const consecutiveHot = hot && this.lastTemperatureHot
    this.lastTemperatureHot = hot
    const log = this.ctx.get('log')
    const health = this.ctx.get('health')
    const reason = 'temperature pressure'
    if (consecutiveHot && !this.thermalPressure) {
      this.thermalSettled = true
      this.thermalHighAt = Date.now()
      log?.write('warn', 'pressure.high', { data: { reason, ...reading } })
      log?.write('info', 'pressure.held', { data: { reason } })
      const { name } = this.ctx.nodes.self()
      health?.tellOnce('pressure', reason, `${name} is too hot: CPU package ${reading.tempC} °C, critical at ${reading.tempCriticalC} °C. The app starts no new builds there until it cools.`)
      this.ctx.nodes.publishVersion()
    } else if (!hot && reading?.tempCriticalC !== undefined) {
      if (this.thermalHighAt !== undefined) {
        log?.write('info', 'pressure.passed', { data: { reason, durationMs: Date.now() - this.thermalHighAt } })
        this.thermalHighAt = undefined
        this.ctx.nodes.publishVersion()
      } else if (this.thermalSettled) return
      this.thermalSettled = true
      health?.over('pressure', reason)
    }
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

  private disk: NodeDiskReading = {}
  private diskLevel: ReturnType<typeof diskLevel>
  private readonly diskStop = new AbortController()
  private diskReadAt = -Infinity
  private diskReadingInFlight = false
  private diskUsageReadAt = -Infinity
  private diskUsageReading = false
  private diskTidying = false
  readonly diskReady: Promise<void>

  get diskLow(): boolean { return this.diskLevel !== undefined }
  get diskHold(): string | undefined { return this.diskLevel === 'critical' ? this.diskHoldLine : undefined }
  get diskReading(): Readonly<NodeDiskReading> { return this.disk }
  private diskHoldLine?: string

  refreshDiskSoon(): void {
    this.diskReadAt = -Infinity
    this.diskUsageReadAt = -Infinity
  }

  private async refreshDisk(folder: string | undefined, now: number): Promise<void> {
    if (folder === undefined || this.diskReadingInFlight || now - this.diskReadAt < DISK_READ_INTERVAL) return
    this.diskReadAt = now
    this.diskReadingInFlight = true
    // Silent: Keep the last safety decision when the volume cannot be sampled.
    const stat = await statfs(folder).catch(() => undefined)
    this.diskReadingInFlight = false
    if (this.diskStop.signal.aborted) return
    if (stat === undefined) {
      delete this.disk.diskFreeBytes
      delete this.disk.diskTotalBytes
      return
    }
    const block = stat.frsize || stat.bsize
    this.disk.diskFreeBytes = stat.bavail * block
    this.disk.diskTotalBytes = stat.blocks * block
    const before = this.diskLevel
    this.diskLevel = diskLevel(this.disk)
    if (this.diskLevel === 'critical') this.diskHoldLine = `Low disk space: ${diskFreeLine(this.disk.diskFreeBytes, this.disk.diskTotalBytes)}`
    if ((before === 'critical') !== (this.diskLevel === 'critical')) {
      checkLine.holdMergesForDisk(this.diskLevel === 'critical')
      this.ctx.get('nodes')?.publishVersion?.()
    }
    this.reportDisk()
    const changed = this.diskLevel !== before
    if (!this.diskUsageReading && (changed || now - this.diskUsageReadAt >= DISK_USAGE_INTERVAL)) {
      this.diskUsageReading = true
      this.diskUsageReadAt = now
      const log = this.ctx.get('log')
      void readDiskUsage(folder, undefined, this.diskStop.signal, this.ctx.get('work')?.workFolder).then(usage => {
        if (this.diskStop.signal.aborted) return
        this.disk.diskUsage = usage
        this.reportDisk()
      }).catch(error => {
        if (!this.diskStop.signal.aborted) log?.error('io.step', 'sampler.ts readDiskUsage', error, { expected: true })
      }).finally(() => { this.diskUsageReading = false })
    }
    if (this.diskLow && changed && !this.diskTidying) {
      this.diskTidying = true
      const log = this.ctx.get('log')
      void Promise.allSettled([this.ctx.get('work')?.tidyForDisk(), sweepMergeTemps(log)]).then(results => {
        for (const result of results) if (result.status === 'rejected') log?.error('io.step', 'sampler.ts disk cleanup', result.reason)
      }).finally(() => { this.diskTidying = false })
    }
  }

  private reportDisk(): void {
    const health = this.ctx.get('health')
    if (health !== undefined) health.observeDisk(this.ctx.nodes.self(), this.disk)
  }

  constructor(ctx: Context, options: SamplerOptions) {
    super(ctx, 'nodeLoad')
    this.refreshMemory(Date.now())
    this.refreshSwap(Date.now())
    this.diskReady = this.refreshDisk(options.dataDir, Date.now())
    const timer = setInterval(() => {
      const current = cpus()
      const busy = cpuBusy(this.previous, current)
      this.previous = current
      if (busy === undefined) return
      const at = Date.now()
      this.refreshMemory(at)
      this.refreshSwap(at)
      void this.refreshDisk(options.dataDir, at)
      const total = totalmem()
      const free = freemem()
      const memoryFreePercent = process.platform === 'darwin' && this.memoryLevel !== undefined
        ? this.memoryLevel : total > 0 ? 100 * free / total : 0
      const [one = 0, five = 0, fifteen = 0] = loadavg()
      const work = ctx.get('work')
      const swap = this.swap
      const sample: NodeLoadSample = {
        at, cpuBusy: busy, cores: current.length, loadAverage: [one, five, fifteen],
        ...(swap?.usedPercent === undefined ? {} : { swapUsedPercent: swap.usedPercent }),
        ...this.temperature,
        ...this.disk,
        memoryUsedBytes: total * (100 - memoryFreePercent) / 100, memoryFreePercent, memoryFreeBytes: free,
        ...(options.appLoad === undefined ? {} : { app: options.appLoad(current.length) }),
        work: work?.load() ?? { agents: 0, checks: checkLine.running, reviews: 0, merges: 0, queued: 0 },
      }
      if (swap?.growing && at - swap.at <= SWAP_MAX_AGE) this.growingSwap.add(sample)
      this.series.push(sample)
      this.trim(at)
      this.updatePressure(at)
      sample.limits = {
        ...(work === undefined ? {} : { builders: work.builderSlots(current.length, one), builderSetting: work.getBuilderLimit() }),
        checks: checkLine.slots(),
      }
    }, NODE_LOAD_INTERVAL_MS).unref()
    ctx.effect(() => () => {
      clearInterval(timer)
      this.diskStop.abort()
      if (this.diskLevel === 'critical') checkLine.holdMergesForDisk(false)
    })
    this.journalLoad(options)
  }

  private journalLoad({ electronMetrics, windowState, sysRoot }: SamplerOptions): void {
    const log = this.ctx.get('log')
    const linux = process.platform === 'linux'
    if (log === undefined && !linux) return
    const loop = monitorEventLoopDelay({ resolution: 20 })
    if (log !== undefined) loop.enable()
    let cpu = process.cpuUsage()
    let lastSampleAt = performance.now()
    let lastDbAt = lastSampleAt
    const toMb = (bytes: number): number => bytes / (1024 ** 2)
    const journal = (temperature?: Temperature): void => {
      if (log === undefined) return
      const now = performance.now()
      const { user, system } = process.cpuUsage(cpu)
      cpu = { user: cpu.user + user, system: cpu.system + system }
      const cpuPct = now > lastSampleAt ? (user + system) / (10 * (now - lastSampleAt)) : 0
      lastSampleAt = now
      const { rss, heapUsed } = process.memoryUsage()
      const eventLoopLagMs = loop.count === 0 ? null : {
        p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6,
      }
      loop.reset()
      const sample = this.series.at(-1)
      const cores = sample?.cores ?? cpus().length
      const work = this.ctx.get('work')?.load()
      const metrics = electronMetrics?.()
      const windowMode = windowState?.()
      let db: ReturnType<Context['db']['loadMetrics']> | undefined
      if (now - lastDbAt >= 60 * MINUTE_MS) {
        lastDbAt = now
        try { db = this.ctx.get('db')?.loadMetrics(Date.now()) }
        catch { log.write('warn', 'node.load_db_failed') }
      }
      log.write('info', 'node.load', { data: {
        load1: sample?.loadAverage[0] ?? loadavg()[0] ?? 0,
        cores,
        cpuIdlePct: sample === undefined ? null : 100 - sample.cpuBusy,
        memFreePct: sample?.memoryFreePercent ?? (100 * freemem() / (totalmem() || 1)),
        ...temperature,
        ...this.disk,
        main: { cpuPct, rssMb: toMb(rss), heapUsedMb: toMb(heapUsed) },
        processCpuUnit: NODE_LOAD_CPU_UNIT,
        ...(windowMode === undefined ? {} : { windowState: windowMode }),
        window: metrics?.window ?? null,
        gpu: metrics?.gpu ?? null,
        ...(metrics === undefined ? {} : { electronProcessCpu: metrics.processCpu }),
        eventLoopLagMs,
        runningAgents: (work?.agents ?? 0) + (work?.reviews ?? 0),
        cliProcs: cliProcessCounts(), checkLineDepth: checkLine.depth,
        ...this.queueMetrics(),
        ...(db === undefined ? {} : { db }),
      } })
    }
    let reading = false
    let disposed = false
    const timer = setInterval(() => {
      if (!linux) return journal()
      if (reading) return
      reading = true
      void readCpuTemperature(sysRoot).then(temperature => {
        reading = false
        if (disposed) return
        this.updateTemperature(temperature)
        journal(temperature)
      })
    }, MINUTE_MS).unref()
    this.ctx.effect(() => () => { disposed = true; clearInterval(timer); loop.disable() })
  }

  private queueMetrics() {
    const projects = this.ctx.get('projects')
    if (projects === undefined) return { reviewsQueued: 0, readyHeld: 0, awaitingMerge: 0 }
    const self = this.ctx.nodes.self().id
    let reviewsQueued = 0
    let readyHeld = 0
    let awaitingMerge = 0
    for (const { project, tasks: board } of projects.boardSnapshot().values()) {
      const held = project.autoRun === true && reviewHold(project, board).held
      const waiting = waitingFor(board)
      for (const task of board) {
        if (task.ownerNode !== self) continue
        if (task.dispatchState === 'awaiting_merge') awaitingMerge += 1
        const heldReady = task.dispatchState === 'held'
          || (task.dispatchState === undefined && (held || task.waitNotice !== undefined))
        if (task.status === 'Backlog' && heldReady && waiting.get(task.id)?.length === 0) readyHeld += 1
      }
      for (const review of projects.reviewSummaries(project.id)) {
        if (review.nodeId === self && review.state === 'queued') reviewsQueued += 1
      }
    }
    return { reviewsQueued, readyHeld, awaitingMerge }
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
    return { latest, ...(latest === null ? {} : { memoryPressure: this.memoryPressure }), series: since === undefined || (latest !== null && latest.at < since)
      ? this.series.slice()
      : this.series.filter(sample => sample.at > since) }
  }

  get latest(): NodeLoadSample | undefined {
    this.trim(Date.now())
    return this.series.at(-1)
  }
}
