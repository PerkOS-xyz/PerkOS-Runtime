import { expect, it } from 'vitest'
import { Work } from '../src/main/core/work'

it('counts executing reviews once even while their dispatch is finishing', () => {
  const work = {
    reviewing: new Set(['task-review', 'still-preparing']),
    runs: new Map([
      ['review-record', { review: true, state: { state: 'working' } }],
      ['queued-review', { review: true, state: { state: 'queued' } }],
      ['agent', { state: { state: 'working' } }],
      ['queued-task', { state: { state: 'queued' } }],
    ]),
    merging: new Set(['merging']),
    mergeBusy: new Set(['merging', 'another-merge']),
  } as unknown as Work
  expect(Work.prototype.load.call(work)).toEqual({ agents: 1, checks: 0, reviews: 1, merges: 2, queued: 1 })
})
