import { identityLabel } from './model'
import { noticeLine } from './review-exits'
import type { Project, Task, TaskReview } from './contract'

/** Conservative chars: reserve half the tokens for instructions, evidence and reply.
 * One char per token also allows for dense code and escaped JSON. */
export function diffBudget(contextWindow?: number, fallback = 30_000): number {
  return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow / 2) : fallback
}

export const REVIEW_DIFF_LIMIT = diffBudget()
export const REVIEW_MERGE_DIFF_CAP = 60_000

/** Availability failures are temporary, including notices saved by older versions. */
export function waitingForReviewer(notice: string | undefined): boolean {
  return notice !== undefined && (notice.startsWith('No reachable reviewer other than the author.')
    || notice.startsWith('Available reviewers cannot guarantee a review without commands or writes.'))
}

/**
 * Shared wording for the review card; person projects retain their original line.
 * @param sparky - whether Sparky moves stuck work in this project; when it does not, or has used its two tries on
 *   this task, the line asks the person instead of promising a retry.
 */
export function reviewCardLine(mode: Project['review'], task: Task, pending?: TaskReview, sparky = true): string {
  if (mode === 'person') return task.result !== undefined ? 'Ready for your review' : ''
  if (task.reviewRetry !== undefined && pending !== undefined) return `Review attempt ${task.reviewRetry.attempts} of 3`
  if (waitingForReviewer(task.reviewNotice)) return 'Waiting for a reviewer'
  // The cause in plain words and what happens next, never the notice as the code wrote it.
  if (task.reviewNotice !== undefined) return noticeLine(task.reviewNotice, sparky && (task.repair?.count ?? 0) < 2)
  if (task.reviewedBy !== undefined) return `Reviewed by ${task.reviewedBy} on ${task.reviewedOn ?? 'a computer'} · ${identityLabel(task.reviews?.find(review => review.state === 'approved' && review.finishedAt === task.reviewedAt)?.observedRuntime)}`
  if (pending !== undefined) return `${pending.agentName} is ${pending.state === 'queued' ? 'queued to review' : 'reviewing'}, round ${Math.min(pending.round, 3)} of 3`
  return task.reviewNotice ?? 'Waiting for you'
}

/** Count unified diff headers and changed lines, excluding file headers. */
export function diffSize(diff: string): string {
  const lines = diff.split('\n')
  const files = lines.filter(line => line.startsWith('diff --git ')).length
  const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length
  const removed = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length
  return `${files} ${files === 1 ? 'file' : 'files'}, +${added}/-${removed} ${added + removed === 1 ? 'line' : 'lines'}`
}

/** Review turn deadlines by runtime, in milliseconds. */
export const REVIEW_TIMEOUTS: Readonly<Record<string, number>> = { grok: 300_000, 'claude-code': 300_000, default: 120_000 }

export function reviewTimeout(runtime: string): number { return REVIEW_TIMEOUTS[runtime] ?? REVIEW_TIMEOUTS.default! }

/** The same refusal line on the board, in the dialog and in project chat. */
export function manualMergeLine(task: Pick<Task, 'mergeRequest' | 'reviewNotice'>): string | undefined {
  const line = task.mergeRequest?.state === 'blocked' ? task.mergeRequest.reason : task.reviewNotice
  return line?.startsWith('Needs a manual merge on GitHub:') ? line : undefined
}

/**
 * The one line a finished card shows: that it was merged, its pull request and who merged it. A task finished
 * without a pull request (done by hand, or through its parts) shows nothing: the column already says Done.
 */
export function doneLine(task: Pick<Task, 'pr' | 'mergeRequest' | 'reviewNotice'>): string | undefined {
  const number = task.pr === undefined ? undefined : /\/pull\/(\d+)/.exec(task.pr)?.[1]
  const by = task.mergeRequest?.mergedBy ?? (task.reviewNotice !== undefined && /^Merged by /.test(task.reviewNotice) ? task.reviewNotice : undefined)
  if (number === undefined && by === undefined) return undefined
  return ['Merged', number === undefined ? undefined : `PR #${number}`, by === undefined ? undefined : by.replace(/^Merged /, '')].filter(part => part !== undefined).join(' · ')
}

