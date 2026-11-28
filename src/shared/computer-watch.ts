import type { ComputerVersion, CoordinationAction, NodeLoadSample, NodeView, Task } from './contract'
import { NODE_LOAD_CPU_UNIT } from './logs'

export interface WatchedComputer extends ComputerVersion { id: string; name: string; behindSince?: number }
export interface ComputerProblem {
  kind: 'offline' | 'behind' | 'busy' | 'update-failed' | 'low-disk'
  nodeId: string
  cause: string
  text: string
  action?: CoordinationAction
}
export type ComputerBoards = ReadonlyArray<ReadonlyArray<Task>>
export const COMPUTER_OFFLINE_MS = 10 * 60_000
const BYTES_PER_GB = 1_000_000_000
export const UPDATE_DISK_MIN_BYTES = 5 * BYTES_PER_GB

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

export function computerProblems(self: WatchedComputer, nodes: readonly NodeView[], boards: ComputerBoards, samples: Readonly<Record<string, readonly NodeLoadSample[]>>, now: number): ComputerProblem[] {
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
    const free = samples[node.id]?.at(-1)?.diskFreeBytes
    if (free !== undefined && free < UPDATE_DISK_MIN_BYTES) {
      problems.push({ kind: 'low-disk', nodeId: node.id, cause: 'low-disk', text: `${node.name} has ${(free / BYTES_PER_GB).toFixed(1)} GB of free disk space. An update needs more free space.` })
    }
  }
  for (const node of [self, ...nodes.filter(node => node.state === 'online')]) {
    const series = samples[node.id] ?? []
    if (!cpuWindow(series, now, 10, cpu => cpu > 80)) continue
    const last = [...series].sort((a, b) => a.at - b.at).at(-1)!
    problems.push({ kind: 'busy', nodeId: node.id, cause: 'busy', text: `${node.name}'s app has used ${Math.round(appCpuPercent(last)!)} percent of one core for 10 minutes. Work: ${last.work.agents} agents, ${last.work.checks} checks, ${last.work.reviews} reviews, ${last.work.merges} merges, ${last.work.queued} queued. If it does not pass, restart the app on it.` })
  }
  return problems
}
