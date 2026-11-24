import type { ReviewRecord, Task, TaskProof, TaskReview } from './contract'

export function countsAsRound(review: Pick<ReviewRecord, 'state' | 'reasons'>, proof: TaskProof[] = []): boolean {
  if (review.state !== 'sent back') return false
  const reasons = review.reasons ?? []
  const appStoppedSuite = proof.some(check => check.label.toLowerCase() === 'tests' && check.status === 'skipped' && check.timedOut)
  if (!reasons.length || reasons.some(reason => reason !== 'commit-pr' && reason !== 'untouched-tests' &&
    (reason !== 'suite-limit' || !appStoppedSuite))) return true
  if (!reasons.includes('untouched-tests')) return false
  const failed = proof.filter(check => check.status === 'failed')
  const tests = failed[0]
  return !(failed.length === 1 && tests?.label === 'Tests'
    && tests?.ownFailedFiles?.length === 0 && (tests?.untouchedFailedFiles?.length ?? 0) > 0)
}


export const roundTwoRethinking = 'Sparky is rethinking this task after two send-backs.'
export const roundLimitRethinking = (rounds: number): string => `Sparky is rethinking this task after ${rounds} send-backs.`
export const stoppedReviewRounds = (rounds: number): string => `Stopped after ${rounds} reviewer rounds. The person needs to review this task.`

export function countedSendBack(task: Pick<Task, 'uncountedReviews'>, review: TaskReview): boolean {
  return review.state === 'sent back' && !task.uncountedReviews?.includes(review.id)
}

export function attemptReviews(task: Task): TaskReview[] {
  const reviews = task.reviews ?? []
  const reset = reviews.findIndex(review => review.id === task.reviewRoundsResetAfter)
  if (reset >= 0) return reviews.slice(reset + 1)
  // Older tasks have no reset marker. Use the current count to leave earlier
  // counted reviews out of this attempt.
  let remaining = task.reviewRounds ?? 0
  for (let index = reviews.length - 1; index >= 0; index--) {
    if (countedSendBack(task, reviews[index]!) && remaining-- === 0) return reviews.slice(index + 1)
  }
  return reviews
}
