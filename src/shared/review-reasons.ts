import type { Task } from './contract'

export const REVIEW_REASON_LABELS = {
  defect: 'defect',
  'own-tests': 'own tests',
  evidence: 'evidence',
  'untouched-tests': 'untouched tests',
  'suite-limit': 'app suite time limit',
  'commit-pr': 'commit or PR',
  'no-work': 'no work',
  other: 'other',
} as const

export function isReviewReason(reason: string): reason is keyof typeof REVIEW_REASON_LABELS {
  return Object.hasOwn(REVIEW_REASON_LABELS, reason)
}

export function reviewReasonLabel(reason: string | undefined): string | undefined {
  return reason !== undefined && isReviewReason(reason) ? REVIEW_REASON_LABELS[reason] : undefined
}
export function latestSendBackReason(task: Pick<Task, 'reviews'> | undefined, at = Infinity): string | undefined {
  const review = task?.reviews?.findLast(review => review.state === 'sent back' && (review.finishedAt ?? review.createdAt) <= at)
  return reviewReasonLabel(review?.reasons?.[0])
}
