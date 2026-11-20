import type { Project, Task } from './contract'
import { manualMergeLine } from './review'
import { CHECKS_OUTSIDE_TEST, CHECKS_WITHOUT_CHANGE, isMergeBaseMoved, MERGE_BASE_MOVED, MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, MERGE_TURN_WAITING } from './review-exits'

export function mergeTurnWaiting(task: Pick<Task, 'dispatchState' | 'reviewNotice' | 'mergeRequest'>): string | undefined {
  if (task.dispatchState !== 'awaiting_merge') return undefined
  const notice = task.mergeRequest?.state === 'merging' ? task.mergeRequest.reason : task.reviewNotice
  return notice?.startsWith(MERGE_TURN_WAITING) ? notice : undefined
}

export function canRetryMergeCard(request: Task['mergeRequest']): boolean {
  return request?.state === 'blocked' && (request.reason.startsWith(CHECKS_WITHOUT_CHANGE) || request.reason === MERGE_BASE_MOVED_STOP)
}

export function canRetryOwnerMerge(task: Pick<Task, 'status' | 'dispatchState' | 'approvalBy' | 'reviewNotice'>): boolean {
  return task.status === 'Review' && task.dispatchState === 'awaiting_merge'
    && task.approvalBy === 'reviewer' && task.reviewNotice === MERGE_BASE_MOVED_BLOCK
}

type OwnerMergeTask = Pick<Task, 'dispatchState' | 'approvalBy' | 'ownerNode' | 'ownerName' | 'reviewNotice'>

type OwnerMergeProject = Pick<Project, 'merger'> & Partial<Pick<Project, 'review'>>

/**
 * What to show while the selected merger defers to the reviewer-approved task's owner. A merger that owns the task
 * itself holds back too, in a project whose review is 'reviewer': the owner may be bringing the latest main into it.
 */
export function ownerMergeLine(project: OwnerMergeProject, task: OwnerMergeTask): string | undefined {
  if (!project.merger || task.dispatchState !== 'awaiting_merge' || task.approvalBy !== 'reviewer'
    || task.ownerNode === undefined || (task.ownerNode === project.merger.nodeId && project.review !== 'reviewer')) return undefined
  if (task.reviewNotice === MERGE_BASE_MOVED || isMergeBaseMoved(task.reviewNotice)) return MERGE_BASE_MOVED
  if (/^(Waiting for you|Needs a manual merge)/.test(task.reviewNotice ?? '')) return undefined
  if (task.reviewNotice === 'Merge stopped by the person.' || task.reviewNotice?.startsWith(CHECKS_OUTSIDE_TEST)) return task.reviewNotice
  if (task.reviewNotice?.startsWith(MERGE_TURN_WAITING)) return task.reviewNotice
  return `Merging on ${task.ownerName ?? 'the owner’s computer'}`
}

/** The merge card's state for a task, or undefined when the task has no card. */
export function mergeCardState(project: OwnerMergeProject, task: Pick<Task, 'mergeRequest'> & OwnerMergeTask): string | undefined {
  const request = task.mergeRequest
  if (!request || (!project.merger && !request.mergedBy) || (task.dispatchState !== 'awaiting_merge' && request.state !== 'merged')) return undefined
  return request.state === 'merged' || ownerMergeLine(project, task) === undefined ? request.state : undefined
}

/**
 * The merges still open in a project, for the chat's tray: merged ones leave
 * it (Sparky says so in the chat), and those waiting for the person come first.
 */
export function pendingMerges<T extends Pick<Task, 'mergeRequest'> & OwnerMergeTask>(project: OwnerMergeProject, tasks: readonly T[]): T[] {
  const rank = (state: string | undefined): number => state === 'ready' ? 0 : state === 'blocked' ? 1 : 2
  // A merge that needs the person on GitHub says so on its card instead.
  return tasks.filter(task => { const state = mergeCardState(project, task); return state !== undefined && state !== 'merged' && manualMergeLine(task) === undefined })
    .sort((a, b) => rank(mergeCardState(project, a)) - rank(mergeCardState(project, b)))
}

/** The owner may have its own check output. A shared merge can supply it for a task owned elsewhere. */
export function mergeFailureOutput(task: Pick<Task, 'status' | 'mergeRequest' | 'mergeCheckOutput'>): string | undefined {
  if (task.status !== 'Review' || task.mergeRequest?.state === 'merged') return undefined
  return task.mergeCheckOutput || task.mergeRequest?.mergeCheckOutput || undefined
}
