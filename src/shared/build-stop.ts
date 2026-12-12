import type { Task } from './contract'

export const STOP_EXACT_BUILD = 'tasks.stopExactBuild'
export const EXACT_BUILD_STOP_RECEIPT = 'tasks.stopExactBuildReceipt'
export const REQUEST_BUILD_STOP = 'tasks.requestBuildStop'
export const PENDING_BUILD_STOP = 'tasks.pendingBuildStop'
export const RECOVER_BUILD_STOP = 'tasks.recoverBuildStop'
export const DISMISS_BUILD_STOP = 'tasks.dismissBuildStop'
export type PendingBuildStop = { requestId: string; attempt: number }
export const BUILD_STOP_RECEIPT_UNAVAILABLE = 'This saved build stop is no longer available.'
export const BUILD_STOP_CHANGED = 'The build changed or its stop was not confirmed. Refresh the task before stopping a run.'
export type BuildStopReceipt = { status: 'requested'; runId: string }
export type BuildStopLookup = BuildStopReceipt | { status: 'not-recorded' }

/** Recovers the exact target from the original selector without using the replacement attempt. */
export function readBuildStopRevision(value: unknown) {
  if (typeof value !== 'string' || value.length > 4_096) return undefined
  let decoded: unknown
  try { decoded = JSON.parse(value) as unknown }
  catch { return undefined }
  if (!Array.isArray(decoded) || decoded.length !== 8) return undefined
  const [projectId, taskId, ownerNode, ownerCounter, runId, attemptId, agentId, seat]: unknown[] = decoded
  if (typeof projectId !== 'string' || !projectId || typeof taskId !== 'string' || !taskId
    || typeof ownerNode !== 'string' || !ownerNode || typeof ownerCounter !== 'number' || !Number.isSafeInteger(ownerCounter) || ownerCounter < 0
    || typeof runId !== 'string' || !runId || typeof attemptId !== 'string' || !attemptId || typeof agentId !== 'string'
    || (seat !== null && typeof seat !== 'string')) return undefined
  return { projectId, taskId, ownerNode, ownerCounter, runId, revision: value }
}

/** Includes the execution, not only the retryable attempt number. */
export function buildStopRevision(task: Task | undefined): string | undefined {
  if (!task?.attempt || !task.ownerNode) return undefined
  const { attemptId, runId, agentId } = task.attempt
  return JSON.stringify([task.projectId, task.id, task.ownerNode, task.ownerCounter ?? 0, runId, attemptId, agentId, task.agentId])
}
