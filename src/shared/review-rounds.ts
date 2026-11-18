import type { ReviewRecord, TaskProof } from './contract'

export function countsAsRound(review: Pick<ReviewRecord, 'state' | 'reasons'>, proof: TaskProof[] = []): boolean {
  if (review.state !== 'sent back') return false
  const reasons = review.reasons ?? []
  if (!reasons.length || reasons.some(reason => reason !== 'commit-pr' && reason !== 'untouched-tests')) return true
  if (!reasons.includes('untouched-tests')) return false
  const failed = proof.filter(check => check.status === 'failed')
  const tests = failed[0]
  return !(failed.length === 1 && tests?.label === 'Tests'
    && tests?.ownFailedFiles?.length === 0 && (tests?.untouchedFailedFiles?.length ?? 0) > 0)
}
