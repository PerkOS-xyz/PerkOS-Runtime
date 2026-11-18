import { describe, expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { REVIEW_LIMIT, reviewHold, reviewHoldLine, reviewHoldNotice } from '../src/shared/review-limit'

const board = (review: number, awaitingMerge = 0): Array<Pick<Task, 'status' | 'dispatchState'>> => [
  ...Array.from({ length: review }, () => ({ status: 'Review' as const })),
  ...Array.from({ length: awaitingMerge }, () => ({ status: 'Review' as const, dispatchState: 'awaiting_merge' as const })),
  { status: 'Backlog', dispatchState: 'awaiting_merge' },
]

describe('the Review limit', () => {
  it('holds new tasks once Review reaches the limit, and lets them go below it', () => {
    expect(reviewHold({ reviewLimit: 3 }, board(3))).toMatchObject({ held: true, inReview: 3, limit: 3 })
    expect(reviewHold({ reviewLimit: 3 }, board(4)).held).toBe(true)
    expect(reviewHold({ reviewLimit: 3 }, board(2))).toMatchObject({ held: false, inReview: 2, limit: 3 })
  })

  it('uses the default when the project sets none, and 0 turns it off', () => {
    expect(reviewHold({}, board(REVIEW_LIMIT)).held).toBe(true)
    expect(reviewHold({}, board(REVIEW_LIMIT - 1)).held).toBe(false)
    expect(reviewHold({ reviewLimit: 0 }, board(40, 40))).toEqual({ held: false, inReview: 40, limit: 0, awaitingMerge: 40, mergeLimit: 0 })
  })

  it('says why new tasks wait', () => {
    expect(reviewHoldLine(reviewHold({}, board(6, 2)))).toBe('New tasks wait: 6 in review (limit 5), 2 awaiting merge (limit 10)')
    // The board shows it only while it runs on its own and the hold is on.
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(1, 4))).toBe('New tasks wait: 1 in review (limit 2), 4 awaiting merge (limit 4)')
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(1, 3))).toBeUndefined()
    expect(reviewHoldNotice({ reviewLimit: 2 }, board(2))).toBeUndefined()
  })
})
