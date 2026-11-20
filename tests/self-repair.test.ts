import { expect, it } from 'vitest'
import { byHuman, repairStepOf, type RepairStep, selfRepairScore, selfRepairTotals, sizeScore } from '../src/shared/self-repair'

const day = new Date(2026, 10, 17, 12).getTime()
const range = { from: new Date(2026, 10, 17).getTime(), to: new Date(2026, 10, 17, 23, 59).getTime() }
const projects = [{ id: 'p', name: 'Project', review: 'reviewer' }, { id: 'q', name: 'Other', review: 'person' }]
const step = (event: string, patch: Partial<RepairStep> = {}): RepairStep => ({ at: day, event, taskId: 't1', projectId: 'p', taskCode: 'TASK-1', ...patch })
const score = (steps: RepairStep[], within = range) => selfRepairScore(steps, projects, within).find(each => each.projectId === 'p')?.total

it('reads size measurements and declines without adding to the repair totals', () => {
  const entry = { ts: new Date(day).toISOString(), projectId: 'p', taskId: 't1' }
  const measured = repairStepOf({ ...entry, event: 'size.measured', data: { over: false } })
  const declined = repairStepOf({ ...entry, event: 'size.declined' })
  expect(measured).toMatchObject({ event: 'size.measured', over: false })
  expect(declined).toMatchObject({ event: 'size.declined' })
  expect(score([measured!, declined!])).toBeUndefined()
})

it('counts size measurements and stops per project within the range', () => {
  const steps = [
    step('size.measured', { over: false }),
    step('size.measured', { taskId: 't2', over: true }),
    step('size.declined', { taskId: 't2' }),
    step('size.declined', { taskId: 't2' }),
    step('repair.size_split', { taskId: 't3' }),
    step('repair.size_split', { taskId: 't3' }),
    step('repair.asked', { taskId: 't4', reason: 'it is larger than the merge limit' }),
    step('repair.asked', { taskId: 't4', reason: 'it is larger than the merge limit', at: day + 1 }),
    step('repair.asked', { taskId: 't5', reason: 'change size before review', asked: false }),
    step('repair.asked', { taskId: 't6', reason: 'diff too large for every reviewer', at: day + 1 }),
    step('repair.size_split', { taskId: 't6' }),
    step('repair.asked', { taskId: 't7', reason: 'checks failed' }),
    step('size.measured', { projectId: 'q', over: true }),
    step('repair.asked', { projectId: 'q', reason: 'change size before review' }),
    step('size.measured', { projectId: 'q', over: true, at: range.to + 1 }),
  ]
  expect(sizeScore(steps, range)).toEqual(new Map([
    ['p', { measured: 2, over: 1, declined: 1, split: 1, handed: 2 }],
    ['q', { measured: 1, over: 1, declined: 0, split: 0, handed: 1 }],
  ]))
})

it('counts a size split alone as repaired and ignores size_fitted', () => {
  expect(score([step('repair.size_split')])).toMatchObject({ repaired: 1, handed: 0 })
  expect(score([step('repair.size_fitted')])).toBeUndefined()
})

it('counts three questions about one task and reason as one handed', () => {
  const asked = [0, 1, 2].map(minute => step('repair.asked', { at: day + minute * 60_000, reason: 'checks failed' }))
  expect(score(asked)).toMatchObject({ repaired: 0, handed: 1, byHand: 0 })
})

it('counts a reminder about a question that stood as nothing', () => {
  expect(score([step('repair.asked', { reason: 'checks failed', asked: false })])).toBeUndefined()
  expect(selfRepairTotals([step('repair.asked', { reason: 'checks failed', asked: false })], new Set()).handed).toBe(0)
})

it('counts a task repaired for two reasons twice', () => {
  const steps = [step('repair.retried', { reason: 'the review was cancelled' }), step('repair.retried', { reason: 'the review was cancelled', at: day + 1 }), step('repair.sent_back', { reason: 'checks failed' })]
  expect(score(steps)).toMatchObject({ repaired: 2, share: 1 })
})

it('counts a send-back by the person or a coordinator, not by a reviewer or Sparky', () => {
  expect(score([step('task.sent_back', { by: 'reviewer' })])).toBeUndefined()
  expect(score([step('task.sent_back', { by: 'sparky' })])).toBeUndefined()
  expect(score([step('task.sent_back', { by: 'computer:n1/coordinator:Claude' })])).toMatchObject({ byHand: 1 })
  expect(score([step('task.sent_back', { by: 'person:window' }), step('task.sent_back', { by: 'person:window', at: day + 5 })])).toMatchObject({ byHand: 1 })
  expect(byHuman('computer:n1')).toBe(false)
  expect(byHuman(undefined)).toBe(false)
})

it('counts an approval by hand only where a reviewer reviews', () => {
  expect(score([step('task.approved', { by: 'person:window' })])).toMatchObject({ byHand: 1 })
  const other = selfRepairScore([step('task.approved', { by: 'person:window', projectId: 'q' })], projects, range)
  expect(other).toEqual([])
})

it('counts routine merges as nothing', () => {
  expect(score([step('task.merged_main'), step('merge.retried', { reason: 'merge limits changed' })])).toBeUndefined()
})

it('gives a share of 0 with nothing to count, not an error', () => {
  const totals = selfRepairTotals([], new Set())
  expect(totals).toEqual({ repaired: 0, handed: 0, byHand: 0 })
  expect(selfRepairScore([], projects, range)).toEqual([])
  const [only] = selfRepairScore([step('repair.asked', { reason: 'x' })], projects, { from: new Date(2026, 10, 16).getTime(), to: range.to })
  expect(only?.days[0]).toMatchObject({ repaired: 0, handed: 0, byHand: 0, share: 0, stuck: null, settledMs: null, topHanded: [] })
  expect(only?.total.share).toBe(0)
})

it('gives the median and the 90th percentile of the time stuck before a repair', () => {
  const steps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(minutes => step('repair.retried', { taskId: `t${minutes}`, reason: 'r', stuckMs: minutes * 60_000 }))
  expect(score(steps)?.stuck).toEqual({ median: 5 * 60_000, p90: 9 * 60_000 })
})

it('times a handed task until its question was settled and names the reasons handed most', () => {
  const steps = [
    step('repair.asked', { reason: 'checks failed' }),
    step('coordination.settled', { at: day + 30 * 60_000 }),
    step('repair.asked', { taskId: 't2', taskCode: 'TASK-2', reason: 'checks failed' }),
    step('review.asked_person', { taskId: 't3', taskCode: 'TASK-3' }),
  ]
  const total = score(steps)
  expect(total?.settledMs).toBe(30 * 60_000)
  expect(total?.topHanded[0]).toEqual({ reason: 'checks failed', count: 2, tasks: ['TASK-1', 'TASK-2'] })
  expect(total?.handed).toBe(3)
})

it('leaves out the lines of another project or outside the range', () => {
  const steps = [
    step('repair.retried', { reason: 'r', projectId: 'q' }),
    step('repair.retried', { reason: 'r', taskId: 't2', at: range.from - 60_000 }),
    step('repair.retried', { reason: 'r', taskId: 't3', at: range.to + 60_000 }),
    step('repair.retried', { reason: 'r', taskId: 't4' }),
  ]
  expect(score(steps)).toMatchObject({ repaired: 1 })
})

it('counts each day on its own and the whole range once', () => {
  const week = { from: new Date(2026, 10, 11).getTime(), to: range.to }
  const steps = [step('repair.asked', { reason: 'r', at: new Date(2026, 10, 12, 9).getTime() }), step('repair.asked', { reason: 'r' })]
  const [project] = selfRepairScore(steps, projects, week)
  expect(project?.days).toHaveLength(7)
  expect(project?.days.map(each => each.handed)).toEqual([0, 1, 0, 0, 0, 0, 1])
  expect(project?.total.handed).toBe(1)
})
