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

it('holds queued reviews for the gap while builder reservations and active merges stay busy', () => {
  const updater = { takingGap: false }
  const runs = new Map([['review', { review: true, state: { state: 'queued' } }]])
  const merging = new Set<string>()
  const mergeCheckStops = new Map<string, Set<AbortController>>()
  const waitingForMergeTurn = new Set<AbortController>()
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes: { updater } }, runs, merging, mergeCheckStops, waitingForMergeTurn, reviewing: new Set(), mergeBusy: new Set(),
    baseChecking: new Set(), shipping: new Map(), editOperations: new Set(), retryingPullRequests: new Set(),
  })

  expect(work.canTakeUpdateGap()).toBe(true)
  expect(work.computerBusy()).toBe(true)
  runs.set('builder', { review: false, state: { state: 'working' } })
  expect(work.canTakeUpdateGap()).toBe(false)
  expect(work.computerBusy()).toBe(true)
  runs.delete('builder')

  updater.takingGap = true
  expect(work.computerBusy()).toBe(false)
  runs.get('review')!.state.state = 'working'
  expect(work.computerBusy()).toBe(true)
  runs.get('review')!.state.state = 'queued'
  merging.add('approved-task')
  expect(work.computerBusy()).toBe(true)
  const merge = new AbortController()
  mergeCheckStops.set('approved-task', new Set([merge]))
  waitingForMergeTurn.add(merge)
  expect(work.computerBusy()).toBe(false)
  waitingForMergeTurn.delete(merge)
  expect(work.computerBusy()).toBe(true)
})
