import type { ComputerVersion, CoordinationAction, DiskAlert, NodeDiskReading, NodeLoadSample, NodeView, Task } from './contract'
import { NODE_LOAD_CPU_UNIT } from './logs'

export interface WatchedComputer extends ComputerVersion { id: string; name: string; behindSince?: number }
export interface ComputerProblem {
  kind: 'offline' | 'behind' | 'busy' | 'update-failed' | 'app-memory'
  nodeId: string
  cause: string
  text: string
  action?: CoordinationAction
}
export type ComputerBoards = ReadonlyArray<ReadonlyArray<Task>>
export const COMPUTER_OFFLINE_MS = 10 * 60_000
const BYTES_PER_GB = 1_000_000_000
function diskFreePercent(free: number, total: number | undefined): number | undefined {
  if (total !== undefined && Number.isFinite(total) && total > 0) return 100 * free / total
}

export function diskLevel(disk: NodeDiskReading | undefined): DiskAlert['level'] | undefined {
  if (disk?.diskFreeBytes === undefined || !Number.isFinite(disk.diskFreeBytes) || disk.diskFreeBytes < 0) return undefined
  const free = disk.diskFreeBytes
  const percent = diskFreePercent(free, disk.diskTotalBytes) ?? Infinity
  if (free < 10 * BYTES_PER_GB || percent < 5) return 'critical'
  if (free < 30 * BYTES_PER_GB || percent < 15) return 'warning'
}

const gb = (bytes: number): string => (bytes / BYTES_PER_GB).toFixed(1) + ' GB'

export function diskFreeLine(free: number, total: number | undefined): string {
  const percent = diskFreePercent(free, total)
  return `${gb(free)} free${percent === undefined ? '' : ` (${percent.toFixed(1)}%)`}`
}

export function diskAlert(node: { id: string; name: string }, disk: NodeDiskReading): DiskAlert | undefined {
  const measured = diskLevel(disk)
  if (measured === undefined || disk.diskFreeBytes === undefined) return undefined
  // Peers that only report free bytes predate the disk hold.
  const level = disk.diskTotalBytes === undefined ? 'warning' : measured
  const usage = disk.diskUsage
  const app = usage === undefined ? 'App disk usage is unavailable.' :
    `PerkOS files use ${gb(usage.worktreesBytes + usage.databaseBytes + usage.backupsBytes + usage.temporaryBytes)}: ${gb(usage.worktreesBytes)} in task folders, ${gb(usage.databaseBytes)} in the database, ${gb(usage.backupsBytes)} in database copies, and ${gb(usage.temporaryBytes)} in temporary copies.`
  const stopped = level === 'critical' ? ' New builds, reviews and merge checks are paused there until space is freed.' : ''
  return { nodeId: node.id, level, text: `${node.name} is low on disk space with ${diskFreeLine(disk.diskFreeBytes, disk.diskTotalBytes)}.${stopped} ${app} PerkOS can clear published folders of finished or deleted tasks and abandoned merge copies. Free other files on that computer if more space is needed.` }
}
const MEMORY_SAMPLE_MAX_GAP_MS = 90_000  // The journal samples every minute.
const MEMORY_LIMITS_GB = { window: 1.5, main: 2.5 } as const
const MEMORY_PROCESSES = ['window', 'main'] as const
type MemoryProcess = typeof MEMORY_PROCESSES[number]
interface MemoryRun {
  at: number
  gb: number
  highSince: number | undefined
  risingSince: number | undefined
  warning: MemoryWarning['reason'] | undefined
  recovered: boolean
}
type MemoryWarning = { process: MemoryProcess; gb: number; reason: 'high' | 'growth' }

export class AppMemoryWatch {
  private readonly runs = new Map<MemoryProcess, MemoryRun>()

  observe(at: number, sample: Record<MemoryProcess, number | undefined>): void {
    if (!Number.isFinite(at)) return
    for (const process of MEMORY_PROCESSES) {
      const mb = sample[process]
      if (mb === undefined || !Number.isFinite(mb) || mb < 0) continue
      const previous = this.runs.get(process)
      if (previous !== undefined && at <= previous.at) continue
      const gb = (mb * 1024 ** 2) / BYTES_PER_GB // The journal records MiB.
      const consecutive = previous !== undefined && at - previous.at <= MEMORY_SAMPLE_MAX_GAP_MS
      const highSince = gb > MEMORY_LIMITS_GB[process] ? (consecutive ? previous.highSince ?? at : at) : undefined
      const risingSince = consecutive && gb > previous.gb ? previous.risingSince ?? previous.at : undefined
      const high = highSince !== undefined && (previous?.warning === 'high' || at - highSince >= 5 * 60_000)
      // A flat reading breaks a new run of growth. An open growth warning needs a drop to clear.
      const grew = (previous?.warning === 'growth' && gb >= previous.gb)
        || (risingSince !== undefined && at - risingSince >= 30 * 60_000)
      const warning = high ? 'high' : grew ? 'growth' : undefined
      const recovered = warning === undefined && (highSince === undefined || previous?.warning === 'growth' || previous?.recovered === true)
      this.runs.set(process, { at, gb, highSince, risingSince, warning, recovered })
    }
  }

  read(now: number): { warnings: MemoryWarning[]; recovered: MemoryProcess[] } {
    const warnings: MemoryWarning[] = []
    const recovered: MemoryProcess[] = []
    for (const [process, run] of this.runs) {
      if (run.at > now || now - run.at > MEMORY_SAMPLE_MAX_GAP_MS) continue
      if (run.warning !== undefined) warnings.push({ process, gb: run.gb, reason: run.warning })
      else if (run.recovered) recovered.push(process)
    }
    return { warnings, recovered }
  }
}

export function computerWork(boards: ComputerBoards, nodeId: string): Task[] {
  return boards.flatMap(board => board.filter(task => task.ownerNode === nodeId && (task.status === 'In progress' || task.status === 'Review' || (task.status === 'Backlog' && (task.parents ?? []).every(id => board.some(parent => parent.id === id && parent.status === 'Done'))))))
}

function appCpuPercent(sample: NodeLoadSample): number | undefined {
  const { app, cores } = sample
  if (app === undefined) return undefined
  return app.cpuUnit === NODE_LOAD_CPU_UNIT ? app.cpuPercent : app.cpuPercent * Math.max(1, cores)
}

/** Missing or stale samples cannot prove continuous CPU use. */
export function cpuWindow(samples: readonly NodeLoadSample[], now: number, minutes: number, test: (cpu: number) => boolean): boolean {
  const window = samples.filter(sample => sample.at >= now - minutes * 60_000 && sample.at <= now).sort((a, b) => a.at - b.at)
  return window.length > 1 && window[0]!.at <= now - minutes * 60_000 + 2_000 && window.at(-1)!.at >= now - 4_000
    && window.every((sample, index) => {
      const cpu = appCpuPercent(sample)
      return cpu !== undefined && test(cpu) && (index === 0 || sample.at - window[index - 1]!.at <= 4_000)
    })
}

export function computerProblems(self: WatchedComputer, nodes: readonly NodeView[], boards: ComputerBoards, samples: Readonly<Record<string, readonly NodeLoadSample[]>>, now: number, memory: readonly MemoryWarning[] = [], view?: string): ComputerProblem[] {
  const problems: ComputerProblem[] = []
  for (const node of nodes) {
    const tasks = computerWork(boards, node.id)
    if (node.state === 'offline' && node.lastSeenAt !== undefined && now - node.lastSeenAt >= COMPUTER_OFFLINE_MS && tasks.length) {
      problems.push({ kind: 'offline', nodeId: node.id, cause: 'offline', text: `${node.name} has not answered for ${Math.floor((now - node.lastSeenAt) / 60_000)} minutes. Tasks: ${tasks.slice(0, 5).map(task => task.code).join(', ')}. Open the app on it, or restart it.` })
    }
  }
  if (nodes.some(node => Date.parse(node.versionDate ?? '') > Date.parse(self.versionDate ?? ''))) {
    const reason = self.keepLatest === false ? 'off' : self.updateError ? undefined : self.updateBlocked ? 'blocked' : self.behindSince !== undefined && now - self.behindSince >= 90 * 60_000 ? 'overdue' : undefined
    if (reason) {
      const why = reason === 'off' ? 'keeping the latest main is off' : reason === 'blocked' ? `the update cannot run: ${self.updateBlocked}` : 'it has been older for 90 minutes'
      problems.push({ kind: 'behind', nodeId: self.id, cause: reason, text: `${self.name} runs an older version because ${why}.`, ...(reason === 'off' ? { action: { kind: 'keep-latest' as const, label: 'Keep it updated', nodeId: self.id } } : {}) })
    }
  }
  for (const node of [self, ...nodes]) {
    if (node.updateError) {
      const reason = node.updateError.split(/\r?\n/, 1)[0]!
      problems.push({ kind: 'update-failed', nodeId: node.id, cause: 'update-failed', text: `The last update on ${node.name} failed: ${reason}. Open Nodes on that computer and update it there.` })
    }
  }
  for (const { process, gb, reason } of memory) {
    const why = reason === 'high' ? `It has stayed above ${MEMORY_LIMITS_GB[process]} GB for five minutes.` : 'Its memory grew for 30 minutes without a drop.'
    const openView = view === undefined ? 'The open view could not be read.' : `The open view was ${view}.`
    problems.push({ kind: 'app-memory', nodeId: self.id, cause: process, text: `The ${process} process on ${self.name} is using ${gb.toFixed(2)} GB of memory. ${openView} ${why}` })
  }
  for (const node of [self, ...nodes.filter(node => node.state === 'online')]) {
    const series = samples[node.id] ?? []
    if (!cpuWindow(series, now, 10, cpu => cpu > 80)) continue
    const last = [...series].sort((a, b) => a.at - b.at).at(-1)!
    problems.push({ kind: 'busy', nodeId: node.id, cause: 'busy', text: `${node.name}'s app has used ${Math.round(appCpuPercent(last)!)} percent of one core for 10 minutes. Work: ${last.work.agents} agents, ${last.work.checks} checks, ${last.work.reviews} reviews, ${last.work.merges} merges, ${last.work.queued} queued. If it does not pass, restart the app on it.` })
  }
  return problems
}
