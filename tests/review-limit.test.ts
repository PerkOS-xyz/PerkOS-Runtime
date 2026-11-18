import { describe, expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { REVIEW_LIMIT, reviewHold, reviewHoldLine, reviewHoldNotice } from '../src/shared/review-limit'

const board = (review: number, awaitingMerge = 0): Array<Pick<Task, 'status' | 'dispatchState'>> => [
  ...Array.from({ length: review }, () => ({ status: 'Review' as const })),
  ...Array.from({ length: awaitingMerge }, () => ({ status: 'Review' as const, dispatchState: 'awaiting_merge' as const })),
  { status: 'Backlog', dispatchState: 'awaiting_merge' },
]

describe('the Review limit', () => {
  it('gives person-waiting tasks a separate cap', () => {
    const people = Array.from({ length: 20 }, () => ({ status: 'Review' as const, reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }))
    expect(reviewHold({ reviewLimit: 10 }, [...board(4), ...people.slice(0, 6)])).toMatchObject({ held: false, inReview: 4, waitingForPerson: 6, personLimit: 20 })
    // Tasks with no notice still need review.
    expect(reviewHold({ reviewLimit: 10 }, board(10))).toMatchObject({ held: true, inReview: 10, waitingForPerson: 0 })
    expect(reviewHold({ reviewLimit: 10 }, people.slice(1)).held).toBe(false)
    const hold = reviewHold({ reviewLimit: 10 }, people)
    expect(hold).toMatchObject({ held: true, inReview: 0, awaitingMerge: 0, waitingForPerson: 20, personLimit: 20 })
    expect(reviewHoldLine(hold)).toContain('20 waiting for person (limit 20)')
    expect(reviewHold({ reviewLimit: 0 }, people).held).toBe(false)
  })

  it('keeps awaiting merge on its own cap even with a person notice', () => {
    const tasks = Array.from({ length: 20 }, () => ({ status: 'Review' as const, dispatchState: 'awaiting_merge' as const, reviewNotice: 'Needs a manual merge on GitHub: merge it yourself' }))
    expect(reviewHold({ reviewLimit: 10 }, tasks)).toMatchObject({ held: true, awaitingMerge: 20, inReview: 0, waitingForPerson: 0 })
    expect(reviewHold({ reviewLimit: 10 }, tasks.slice(1)).held).toBe(false)
  })

  it.each(['Waiting for you: diff too large for every reviewer (70000 characters, 1315 changed lines; the largest reviewer reads 4096 characters in all). Split the task or review it yourself.', 'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit'])('counts %s as waiting for the person', reviewNotice => {
    expect(reviewHold({}, [{ status: 'Review', reviewNotice }])).toMatchObject({ inReview: 0, waitingForPerson: 1 })
  })

  it('holds new tasks once Review reaches the limit, and lets them go below it', () => {
    expect(reviewHold({ reviewLimit: 3 }, board(3))).toMatchObject({ held: true, inReview: 3, limit: 3 })
    expect(reviewHold({ reviewLimit: 3 }, board(4)).held).toBe(true)
    expect(reviewHold({ reviewLimit: 3 }, board(2))).toMatchObject({ held: false, inReview: 2, limit: 3 })
  })

  it('uses the default when the project sets none, and 0 turns it off', () => {
    expect(reviewHold({}, board(REVIEW_LIMIT)).held).toBe(true)
    expect(reviewHold({}, board(REVIEW_LIMIT - 1)).held).toBe(false)
    expect(reviewHold({ reviewLimit: 0 }, board(40, 40))).toEqual({ held: false, inReview: 40, limit: 0, awaitingMerge: 40, mergeLimit: 0, waitingForPerson: 0, personLimit: 0 })
  })

  it('says why new tasks wait', () => {
    expect(reviewHoldLine(reviewHold({}, board(6, 2)))).toBe('New tasks wait: 6 in review (limit 5), 2 awaiting merge (limit 10), 0 waiting for person (limit 10)')
    // The board shows it only while it runs on its own and the hold is on.
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(1, 4))).toBe('New tasks wait: 1 in review (limit 2), 4 awaiting merge (limit 4), 0 waiting for person (limit 4)')
    expect(reviewHoldNotice({ autoRun: true, reviewLimit: 2 }, board(1, 3))).toBeUndefined()
    expect(reviewHoldNotice({ reviewLimit: 2 }, board(2))).toBeUndefined()
  })
})
