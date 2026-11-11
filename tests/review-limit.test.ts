import { describe, expect, it } from 'vitest'
import { REVIEW_LIMIT, reviewHold, reviewHoldLine, reviewHoldNotice } from '../src/shared/review-limit'

const board = (review: number, backlog = 2): Array<{ status: 'Review' | 'Backlog' }> => [
  ...Array.from({ length: review }, () => ({ status: 'Review' as const })),
  ...Array.from({ length: backlog }, () => ({ status: 'Backlog' as const })),
]

describe('the Review limit', () => {
  it('holds new tasks once Review reaches the limit, and lets them go below it', () => {
    expect(reviewHold({ reviewLimit: 3 }, board(3))).toEqual({ held: true, inReview: 3, limit: 3 })
    expect(reviewHold({ reviewLimit: 3 }, board(4)).held).toBe(true)
    expect(reviewHold({ reviewLimit: 3 }, board(2))).toEqual({ held: false, inReview: 2, limit: 3 })
  })

  it('uses the default when the project sets none, and 0 turns it off', () => {
    expect(reviewHold({}, board(REVIEW_LIMIT)).held).toBe(true)
    expect(reviewHold({}, board(REVIEW_LIMIT - 1)).held).toBe(false)
    expect(reviewHold({ reviewLimit: 0 }, board(40))).toEqual({ held: false, inReview: 40, limit: 0 })
  })

  it('says why new tasks wait', () => {
    expect(reviewHoldLine({ held: true, inReview: 6, limit: 5 })).toBe('New tasks wait: 6 in Review, limit 5')
    // The board shows it only while it runs on its own and the hold is on.
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(2))).toBe('New tasks wait: 2 in Review, limit 2')
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(1))).toBeUndefined()
    expect(reviewHoldNotice({ reviewLimit: 2 }, board(2))).toBeUndefined()
  })
})
