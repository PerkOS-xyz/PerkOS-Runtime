import type { Task } from './contract'
import { readReviewFeedbackAnchor, type ReviewFeedbackAnchor } from './review-feedback'
import { folderDeliveryApprovalRevision, reviewDeliveryRevision } from './review'

export const COMMENT_ON_REVIEW = 'tasks.commentOnReview'
export const REVIEW_COMMENT_CHARS = 2000
export const REVIEW_COMMENT_LIMIT = 50

export interface ReviewComment {
  id: string
  text: string
  author: string
  at: number
  revision: string
  delivery?: string
  anchor?: ReviewFeedbackAnchor
}

export function reviewCommentRevision(task: Task): string {
  return folderDeliveryApprovalRevision(task) ?? reviewDeliveryRevision(task)
}

export function readReviewComments(value: unknown): ReviewComment[] {
  if (!Array.isArray(value) || value.length > REVIEW_COMMENT_LIMIT) return []
  return value.flatMap(item => {
    if (typeof item !== 'object' || item === null) return []
    const { id, text, author, at, revision, delivery, anchor } = item as Partial<ReviewComment>
    if (typeof id !== 'string' || !/^review-comment:[a-f0-9]{64}$/.test(id)
      || typeof text !== 'string' || text.trim() === '' || text.length > REVIEW_COMMENT_CHARS
      || typeof author !== 'string' || author.length === 0 || author.length > 200
      || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0
      || typeof revision !== 'string' || revision.length === 0 || revision.length > 64 * 1024) return []
    const reference = readReviewFeedbackAnchor(anchor)
    if (anchor !== undefined && reference === undefined) return []
    return [{ id, text, author, at, revision,
      ...(typeof delivery === 'string' && delivery.length <= 100 ? { delivery } : {}),
      ...(reference === undefined ? {} : { anchor: reference }),
    }]
  })
}
