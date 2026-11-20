import { expect, it } from 'vitest'
import { Work } from '../src/main/core/work'

it('reports builder capacity using executing builds while queued work waits', () => {
  const load = { pressure: false, read: () => ({ latest: null }) }
  const work = { builderLimit: 3, ctx: { nodes: {}, get: () => load }, load: () => ({ agents: 1, queued: 9 }) } as unknown as Work
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 3, running: 1, queued: 9 })
  expect(Work.prototype.builderStatus.call(work).cores).toBeGreaterThan(0)
  // Memory pressure leaves no builder slot for a task another computer would send.
  load.pressure = true
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 0, running: 1, queued: 9, hold: { kind: 'pressure' } })
})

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
  Object.assign(work, { builderLimit: 3, ctx: { nodes: {}, get: () => undefined }, load: () => Work.prototype.load.call(work) })
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 3, running: 1, queued: 1 })
  expect(Work.prototype.load.call(work)).toEqual({ agents: 1, checks: 0, reviews: 1, merges: 2, queued: 1 })
})
