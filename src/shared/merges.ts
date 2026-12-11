import type { MergeSubmission, Project, Task } from './contract'
import { manualMergeLine } from './review'
import { CHECKS_OUTSIDE_TEST, CHECKS_WITHOUT_CHANGE, isGithubMergeRetry, isMergeBaseMoved, MERGE_BASE_MOVED, MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, MERGE_BASE_REWRITTEN, isMergeTurnWaiting, isMergeTurnRetry, MERGE_TURN_COOLING, MERGE_TURN_LOW_DISK, MERGE_TURN_MEMORY, MERGE_TURN_STOP, MERGE_TURN_WAITING } from './review-exits'

export const MERGE_RESULT_UNCONFIRMED = 'The merge outcome is unconfirmed. PerkOS will keep this merge on hold while it checks the pull request.'

export function hasPendingMergeRequest(request: Task['mergeRequest']): request is NonNullable<Task['mergeRequest']> & { submission: MergeSubmission } {
  return request?.submission !== undefined && request.state !== 'merged'
}

export function hasPendingMergeSubmission(task: Pick<Task, 'mergeRequest' | 'ownerMergeSubmission' | 'pr' | 'status'> | undefined): boolean {
  const owner = task?.ownerMergeSubmission
  return hasPendingMergeRequest(task?.mergeRequest)
    || owner !== undefined && owner.commit === undefined && owner.pr === task?.pr && task?.status !== 'Done'
}

export function mergeElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function mergeTurnWaitNotice(holder?: string): string {
  return holder ? `${MERGE_TURN_WAITING} (held by ${holder}).` : `${MERGE_TURN_WAITING}.`
}

/** A wait for this computer to cool, free memory or free disk space: the notice carries no holder. */
export function isMachineHoldNotice(notice: string | undefined): notice is string {
  return notice === MERGE_TURN_COOLING || notice === MERGE_TURN_MEMORY || notice?.startsWith(MERGE_TURN_LOW_DISK) === true
}

/** Older mergers can change the notice without replacing the saved wait. */
export function mergeTurnWaitMatches(notice: string | undefined, wait: Task['mergeTurnWait']): wait is NonNullable<Task['mergeTurnWait']> {
  return wait !== undefined && (notice === mergeTurnWaitNotice(wait.holder)
    || (wait.holder === undefined && isMachineHoldNotice(notice)))
}

/** Format the saved wait in the window, leaving legacy notices intact. */
export function formatMergeTurnWait(notice: string | undefined, wait: Task['mergeTurnWait'], now: number): string | undefined {
  if (!mergeTurnWaitMatches(notice, wait)) return notice
  const waiting = `${MERGE_TURN_WAITING} for ${mergeElapsed(now - wait.since)}`
  if (isMachineHoldNotice(notice)) {
    return waiting + notice.slice(MERGE_TURN_WAITING.length)
  }
  if (!wait.holder) return waiting + '.'
  const holding = wait.holderSince === undefined ? '' : ` for ${mergeElapsed(now - wait.holderSince)}`
  return `${waiting} (held by ${wait.holder}${holding}).`
}

export function canRetryMergeCard(request: Task['mergeRequest']): boolean {
  return request?.state === 'blocked' && (request.reason.startsWith(CHECKS_WITHOUT_CHANGE) || request.reason === MERGE_BASE_MOVED_STOP || request.reason === MERGE_BASE_REWRITTEN)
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
  if (isMergeTurnWaiting(task.reviewNotice) || isMergeTurnRetry(task.reviewNotice) || isGithubMergeRetry(task.reviewNotice)) return task.reviewNotice
  if (/^(Waiting for you|Needs a manual merge)/.test(task.reviewNotice ?? '')) return undefined
  if (task.reviewNotice?.startsWith(MERGE_TURN_STOP) || task.reviewNotice === 'Merge stopped by the person.' || task.reviewNotice?.startsWith(CHECKS_OUTSIDE_TEST)) return task.reviewNotice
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

/** A selected merger can resume either of these waits using the existing approval. */
export function mergeTurnCardNotice(card: Task['mergeRequest']): string | undefined {
  if (card?.state === 'merging' && isMergeTurnWaiting(card.reason)) return card.reason
  if (card?.state === 'retry' && (isMergeTurnRetry(card.reason) || isGithubMergeRetry(card.reason))) return card.reason
  return undefined
}

/** The turn notice on either the selected merger's card or the reviewing owner's task. */
export function mergeTurnLine(task: Pick<Task, 'dispatchState' | 'mergeRequest' | 'reviewNotice'>): string | undefined {
  if (task.dispatchState !== 'awaiting_merge') return undefined
  const card = mergeTurnCardNotice(task.mergeRequest)
  if (card !== undefined) return card
  if (isMergeTurnWaiting(task.reviewNotice) || isMergeTurnRetry(task.reviewNotice) || isGithubMergeRetry(task.reviewNotice)
    || task.reviewNotice?.startsWith(MERGE_TURN_STOP)) return task.reviewNotice
  return undefined
}
