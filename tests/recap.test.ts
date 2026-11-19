import { describe, expect, it } from 'vitest'
import {
  combineHeld, computerParts, dayBuckets, distinctDone, EARLIER_TASKS, firstDone, foldedLine, handledLine, heldLine, heldTime, recapRange, recapStartsFolded,
  startOfDay, weekTable, type StatusChange,
} from '../src/shared/recap'
import { statsTable, type StatFacts, type StatStep } from '../src/shared/stats'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const now = new Date(2026, 10, 17, 14, 0, 0).getTime()

describe('the range', () => {
  it('runs from the seen mark to now', () => {
    expect(recapRange('since', now, now - 6 * HOUR)).toEqual({ from: now - 6 * HOUR, to: now })
  })
  it('starts at local midnight without a mark, and for Today', () => {
    expect(recapRange('since', now).from).toBe(startOfDay(now))
    expect(recapRange('today', now, now - 6 * HOUR).from).toBe(startOfDay(now))
  })
  it('never reaches back more than 7 days', () => {
    expect(recapRange('since', now, now - 20 * DAY).from).toBe(now - 7 * DAY)
    expect(recapRange('week', now).from).toBeGreaterThanOrEqual(now - 7 * DAY)
    expect(recapRange('week', now).from).toBe(startOfDay(now, 6))
  })
  it('ignores a mark in the future', () => {
    expect(recapRange('since', now, now + HOUR).from).toBe(startOfDay(now))
  })
})

describe('the folded card', () => {
  it('starts folded under 60 minutes, or with nothing Done and nothing waiting', () => {
    expect(recapStartsFolded({ from: now - 59 * 60_000, to: now }, 5, 5)).toBe(true)
    expect(recapStartsFolded({ from: now - 60 * 60_000, to: now }, 5, 0)).toBe(false)
    expect(recapStartsFolded({ from: now - 5 * HOUR, to: now }, 0, 0)).toBe(true)
    expect(recapStartsFolded({ from: now - 5 * HOUR, to: now }, 0, 2)).toBe(false)
  })
  it('says the line in one sentence', () => {
    expect(foldedLine(19, 3)).toBe('Today: 19 Done · 3 wait for you')
    expect(foldedLine(1, 1)).toBe('Today: 1 Done · 1 waits for you')
  })
})

describe('Done tasks', () => {
  const range = { from: 1000, to: 5000 }
  it('counts each task once and leaves out tasks no longer Done or deleted', () => {
    const history: StatusChange[] = [
      { taskId: 'a', status: 'Done', at: 1500 },
      { taskId: 'a', status: 'Review', at: 2000 },
      { taskId: 'a', status: 'Done', at: 2500 },
      { taskId: 'b', status: 'Done', at: 1600 },
      { taskId: 'c', status: 'Done', at: 1700 },
      { taskId: 'd', status: 'Done', at: 500 },
      { taskId: 'e', status: 'Done', at: 6000 },
    ]
    const board = new Map([['a', 'Done'], ['b', 'Review'], ['d', 'Done'], ['e', 'Done']])
    const found = firstDone(history, board, range)
    // a once, at its first change; b moved back; c was deleted; d and e are outside.
    expect([...found]).toEqual([['a', 1500]])
  })
  it('joins the computers once per task', () => {
    const one = { taskId: 't1', projectId: 'p', at: 20, name: 'One' }
    const merged = distinctDone([{ done: [one] }, { done: [{ ...one, at: 10, ownerNode: 'n1', code: 'P-1' }] }, {}])
    expect(merged).toEqual([{ taskId: 't1', projectId: 'p', at: 10, name: 'One', ownerNode: 'n1', code: 'P-1' }])
  })
  it('splits the parts by computer and keeps Earlier tasks last', () => {
    const names = new Map([['n1', 'PerkOS'], ['n2', 'Mac mini']])
    const parts = computerParts([{ ownerNode: 'n2' }, { ownerNode: 'n1' }, { ownerNode: 'n1' }, {}, {}, {}], names)
    expect(parts.map(part => [part.name, part.count])).toEqual([['PerkOS', 2], ['Mac mini', 1], [EARLIER_TASKS, 3]])
    expect(parts.at(-1)?.nodeId).toBeUndefined()
  })
})

describe('the lines that show only when they happened', () => {
  const step = (name: StatStep['step'], at: number, extra: Partial<StatStep> = {}): StatStep => ({ at, step: name, taskId: '', projectId: 'p', ...extra })
  it('pairs held with released, clipped to the range', () => {
    const steps = [step('scheduler.held', 0, { limit: 5 }), step('scheduler.released', 35 * 60_000)]
    expect(heldTime(steps, { from: 10 * 60_000, to: HOUR }, HOUR)).toEqual([{ projectId: 'p', ms: 25 * 60_000, limit: 5 }])
    // Still held: it counts up to now.
    expect(heldTime([step('scheduler.held', 0, { limit: 5 })], { from: 0, to: HOUR }, 30 * 60_000)).toEqual([{ projectId: 'p', ms: 30 * 60_000, limit: 5 }])
  })
  it('shows the held line only above zero', () => {
    expect(heldLine([])).toBeUndefined()
    expect(heldLine([{ projectId: 'p', ms: 0, limit: 5 }])).toBeUndefined()
    expect(heldLine([{ projectId: 'p', ms: 35 * 60_000, limit: 5 }])?.text).toBe('New work waited 35 min for room in Review (limit 5)')
    expect(combineHeld([{ held: [{ projectId: 'p', ms: 10, limit: 5 }] }, { held: [{ projectId: 'p', ms: 20, limit: 5 }] }])).toEqual([{ projectId: 'p', ms: 20, limit: 5 }])
  })
  it('shows the handled line only above zero, with its causes', () => {
    expect(handledLine(0, 0)).toBeUndefined()
    expect(handledLine(9, 9)).toBe('Handled on their own: 9 reviews could not finish and ran again (timed out 9)')
    expect(handledLine(1, 0)).toBe('Handled on their own: 1 review could not finish and ran again (other 1)')
  })
})

describe('the 7 days', () => {
  it('keeps empty days', () => {
    const buckets = dayBuckets([startOfDay(now) + HOUR, startOfDay(now, 3) + HOUR, startOfDay(now, 3) + 2 * HOUR], now)
    expect(buckets).toHaveLength(7)
    expect(buckets.map(bucket => bucket.count)).toEqual([0, 0, 0, 2, 0, 0, 1])
  })
  it('shows "?" for a computer that could not be reached, never 0', () => {
    const facts = (nodeId: string): StatFacts => ({ nodeId, nodeName: nodeId, from: 0, to: 1000, projects: [{ id: 'p', name: 'P' }], agents: [], steps: [], reviews: [], tasks: [] })
    const table = statsTable([facts('a')], { by: 'computer', now: 1000 })
    const view = weekTable(table, 'computer', [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], new Set(['b']))
    expect(view.columns.map(column => [column.id, column.missing])).toEqual([['a', false], ['b', true]])
    const row = view.rows.find(item => item.metric === 'reviews')!
    expect(row.cells).toEqual(['0', '?'])
    expect(view.rows.map(item => item.label)).toContain('Agent busy time')
    expect(view.rows).toHaveLength(11)
  })
  it('has the metrics the card reads by name', () => {
    const table = statsTable([{ nodeId: 'a', nodeName: 'a', from: 0, to: 1000, projects: [], agents: [], steps: [], reviews: [], tasks: [] }], { by: 'computer', now: 1000 })
    const names = table.rows.map(row => row.metric)
    for (const metric of ['tasksReviewed', 'timedOut', 'startToDone', 'failed', 'reviewedTwice', 'busyMs', 'mergedByApp', 'mergedByHand']) expect(names, metric).toContain(metric)
  })
})
