/**
 * When either the review queue or the merge queue reaches its limit,
 * the project’s computers start no new task on their own, so work gets finished before
 * more is begun. The person can still start a task by hand.
 */
import type { Project, Task } from './contract'

/** How many tasks may need review before new ones stop starting on their own. */
export const REVIEW_LIMIT = 5
/** The most the setting accepts; 0 turns the limit off. */
export const REVIEW_LIMIT_MAX = 99

export interface ReviewHold {
  /** True when either queue pauses automatic starts. */
  held: boolean
  inReview: number
  awaitingMerge: number
  mergeLimit: number
  /** 0 when the project has no limit. */
  limit: number
}

/** @returns whether the project holds new tasks now, with the numbers to say why. */
export function reviewHold(project: Pick<Project, 'reviewLimit'>, tasks: ReadonlyArray<Pick<Task, 'status' | 'dispatchState'>>): ReviewHold {
  const limit = project.reviewLimit ?? REVIEW_LIMIT
  const review = tasks.filter(task => task.status === 'Review')
  const awaitingMerge = review.filter(task => task.dispatchState === 'awaiting_merge').length
  const inReview = review.length - awaitingMerge
  const mergeLimit = limit * 2
  const held = limit > 0 && (inReview >= limit || awaitingMerge >= mergeLimit)
  return { held, inReview, limit, awaitingMerge, mergeLimit }
}

/** The counts behind a hold or release. */
export function reviewHoldLine(hold: ReviewHold): string {
  return `${hold.held ? 'New tasks wait' : 'New tasks can start'}: ${hold.inReview} in review (limit ${hold.limit}), ${hold.awaitingMerge} awaiting merge (limit ${hold.mergeLimit})`
}

/** What the Backlog column says while new tasks wait. Nothing when the board does not run on its own: nothing would start anyway. */
export function reviewHoldNotice(project: Pick<Project, 'reviewLimit' | 'autoRun'>, tasks: ReadonlyArray<Pick<Task, 'status' | 'dispatchState'>>): string | undefined {
  const hold = reviewHold(project, tasks)
  return project.autoRun === true && hold.held ? reviewHoldLine(hold) : undefined
}
