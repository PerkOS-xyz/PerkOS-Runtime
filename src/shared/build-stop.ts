import type { Task } from './contract'

export const STOP_EXACT_BUILD = 'tasks.stopExactBuild'
export const BUILD_STOP_CHANGED = 'The build changed or its stop was not confirmed. Refresh the task before stopping a run.'
export type BuildStopReceipt = { status: 'requested'; runId: string }

/** Includes the execution, not only the retryable attempt number. */
export function buildStopRevision(task: Task | undefined): string | undefined {
  if (!task?.attempt || !task.ownerNode) return undefined
  const { attemptId, runId, agentId } = task.attempt
  return JSON.stringify([task.projectId, task.id, task.ownerNode, task.ownerCounter ?? 0, runId, attemptId, agentId, task.agentId])
}
