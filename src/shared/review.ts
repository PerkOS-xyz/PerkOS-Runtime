import type { Project, ReviewRecord, Task } from './contract'

export const REVIEW_DIFF_LIMIT = 30_000

/** Shared wording for the review card; person projects retain their original line. */
export function reviewCardLine(mode: Project['review'], task: Task, pending?: ReviewRecord): string {
  if (mode === 'person') return task.result !== undefined ? 'Ready for your review' : ''
  if (task.reviewNotice !== undefined) return task.reviewNotice
  if (task.reviewedBy !== undefined) return `Reviewed by ${task.reviewedBy} on ${task.reviewedOn ?? 'a computer'}`
  if (pending !== undefined) return `${pending.agentName} is ${pending.state === 'queued' ? 'queued to review' : 'reviewing'}, round ${Math.min(pending.round, 3)} of 3`
  return task.reviewNotice ?? 'Waiting for you'
}
