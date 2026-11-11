import { identityLabel } from './model'
import type { Project, ReviewRecord, Task } from './contract'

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

/** Shared wording for the review card; person projects retain their original line. */
export function reviewCardLine(mode: Project['review'], task: Task, pending?: ReviewRecord): string {
  if (mode === 'person') return task.result !== undefined ? 'Ready for your review' : ''
  if (task.reviewRetry !== undefined && pending !== undefined) return `Review attempt ${task.reviewRetry.attempts} of 3`
  if (waitingForReviewer(task.reviewNotice)) return 'Waiting for a reviewer'
  if (task.reviewNotice !== undefined) return task.reviewRetry === undefined ? task.reviewNotice : `Review attempt ${task.reviewRetry.attempts} of 3. ${task.reviewNotice}${task.reviewRetry.attempts >= 3 ? ' The person needs to review this task.' : ''}`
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
