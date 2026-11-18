import type { CoordinationMessage, Project, Task } from './contract'
import { wasMerged } from './leftover'
import { needsYou, type NeedsYouItem } from './needs-you'

export const DIGEST_DAY_MS = 86_400_000
export const DIGEST_MAX_RANGE_MS = 7 * DIGEST_DAY_MS

interface RunningTask {
  code: Task['code']
  name: string
  agent: string | undefined
  computer: string | undefined
  stage: 'queued' | 'building' | 'in review' | 'merging'
}

export interface Digest {
  projectId: string
  projectName: string
  since: number
  until: number
  merged: ReturnType<typeof taskReport>[]
  mergedCount: number
  running: RunningTask[]
  runningCount: number
  needsYou: NeedsYouItem[]
  text: string
}

/** The public result of a task, from its title and pull request metadata. */
export function taskReport(task: Task) {
  const merge = task.mergeRequest
  const proof = task.proof?.findLast(item => item.label === 'Merged' && item.status === 'passed')
  const summary = task.changeSummary?.trim() || merge?.summary.trim() || task.name
  const flat = summary.replace(/\s+/g, ' ').trim()
  return {
    taskId: task.id,
    code: task.code,
    name: task.name,
    summary: flat.length <= 300 ? flat : `${flat.slice(0, 299)}…`,
    pr: task.pr || merge?.pr || undefined,
    at: merge?.mergedAt ?? proof?.at ?? task.statusAt ?? task.updatedAt,
    by: merge?.mergedBy,
  }
}

function runningStage(task: Task): RunningTask['stage'] {
  const merge = task.mergeRequest?.state
  if (merge === 'merging' || merge === 'retry' || task.dispatchState === 'awaiting_merge') return 'merging'
  if (task.dispatchState === 'queued' || task.dispatchState === 'after_update') return 'queued'
  if (task.dispatchState === 'working' || task.status === 'In progress') return 'building'
  return 'in review'
}

/** Report completions in (since, until] and the current work on the board. */
export function digest({ project, tasks, messages, since, until }: {
  project: Pick<Project, 'id' | 'name' | 'selfRepair' | 'merger'>
  tasks: readonly Task[]
  messages: readonly CoordinationMessage[]
  since: number
  until: number
}): Digest | undefined {
  since = Math.min(until, Math.max(since, until - DIGEST_MAX_RANGE_MS))
  const attention = needsYou(project, tasks, messages, { publicReasons: true })
  const waiting = new Set(attention.map(item => item.taskId))
  const merged = tasks
    .filter(task => task.mergeRequest?.state === 'merged' || wasMerged(task) || (task.status === 'Done' && !(task.pr || task.mergeRequest?.pr)))
    .map(taskReport)
    .filter(report => report.at > since && report.at <= until)
    .sort((a, b) => b.at - a.at)
  const running = tasks
    .filter(task => (task.status === 'In progress' || task.status === 'Review') && !waiting.has(task.id))
    .map(task => ({ code: task.code, name: task.name, agent: task.agentName ?? task.agentId, computer: task.ownerName ?? task.ownerNode, stage: runningStage(task) }))
  if (merged.length === 0 && running.length === 0 && attention.length === 0) return undefined

  const counts = `since ${new Date(since).toISOString().slice(11, 16)} UTC: ${merged.length} merged, ${running.length} running, ${attention.length} need you`
  const name = project.name.replace(/\s+/g, ' ').trim()
  const details = attention.slice(0, 2).map(item => `${item.code ?? (item.taskId === undefined ? 'Question' : 'Task')}: ${item.reason}`).join('; ')
  const suffix = details === '' ? '.' : ` (${details}).`
  const text = `${name.length <= 100 ? name : name.slice(0, 99) + '…'} ${counts}${suffix}`.replace(/\s+/g, ' ')
  return {
    projectId: project.id, projectName: project.name, since, until,
    merged: merged.slice(0, 20), mergedCount: merged.length,
    running: running.slice(0, 20), runningCount: running.length,
    needsYou: attention, text: text.length <= 240 ? text : text.slice(0, 239) + '…',
  }
}
