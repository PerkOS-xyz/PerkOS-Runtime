import { createHash } from 'node:crypto'
import type { Task } from '../../shared/contract'
import { reviewDeliveryRevision } from '../../shared/review'

/** Older owners must not treat a queued exact question as an unscoped review request. */
export const EXACT_REVIEW_QUESTION = 'review-again-exact'
export const REVIEW_QUESTION_CHANGED = 'This review question no longer matches the delivery. Open the current review to try again.'

export function reviewQuestionRevision(task: Task): string {
  const last = task.reviews?.at(-1)
  return createHash('sha256').update(JSON.stringify([
    task.projectId, task.ownerCounter ?? 0, reviewDeliveryRevision(task), task.result, task.folderDeliveries?.at(-1),
    task.reviewAttempt, task.reviewRounds, task.reviewRoundLimit, task.reviewNotice, task.reviewedAt,
    last?.id, last?.state, last?.finishedAt,
  ])).digest('hex')
}
