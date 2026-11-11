/**
 * The Review limit: while a project has this many tasks waiting in Review,
 * its computers start no new task on their own, so work gets finished before
 * more is begun. The person can still start a task by hand.
 */
import type { Project, Task } from './contract'

/** How many tasks may wait in Review before new ones stop starting on their own. */
export const REVIEW_LIMIT = 5
/** The most the setting accepts; 0 turns the limit off. */
export const REVIEW_LIMIT_MAX = 99

export interface ReviewHold {
  /** True when new tasks wait for Review to empty. */
  held: boolean
  inReview: number
  /** 0 when the project has no limit. */
  limit: number
}

/** @returns whether the project holds new tasks now, with the numbers to say why. */
export function reviewHold(project: Pick<Project, 'reviewLimit'>, tasks: ReadonlyArray<Pick<Task, 'status'>>): ReviewHold {
  const limit = project.reviewLimit ?? REVIEW_LIMIT
  const inReview = tasks.filter(task => task.status === 'Review').length
  return { held: limit > 0 && inReview >= limit, inReview, limit }
}

/** What the board says while it holds. */
export function reviewHoldLine(hold: ReviewHold): string {
  return `New tasks wait: ${hold.inReview} in Review, limit ${hold.limit}`
}

/** What the Backlog column says while new tasks wait. Nothing when the board does not run on its own: nothing would start anyway. */
export function reviewHoldNotice(project: Pick<Project, 'reviewLimit' | 'autoRun'>, tasks: ReadonlyArray<Pick<Task, 'status'>>): string | undefined {
  const hold = reviewHold(project, tasks)
  return project.autoRun === true && hold.held ? reviewHoldLine(hold) : undefined
}
