import type { Task } from './contract'

/** The public result of a task, from its title and pull request metadata. */
export function taskReport(task: Task & { statusAt?: number }) {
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
