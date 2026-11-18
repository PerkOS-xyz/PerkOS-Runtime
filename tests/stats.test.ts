import { expect, it } from 'vitest'
import { median, p90, type StatFacts, type StatReview, type StatStep, statsTable } from '../src/shared/stats'
import { repairOf, stepOf } from '../src/main/core/stats'

const DAY = 86_400_000
const from = 1_000 * DAY
const to = from + 2 * DAY

function facts(nodeId: string, extra: Partial<StatFacts> = {}): StatFacts {
  return { nodeId, nodeName: nodeId.toUpperCase(), from, to, projects: [{ id: 'p1', name: 'One' }], agents: [{ id: 'a1', name: 'Ann' }], steps: [], reviews: [], tasks: [], ...extra }
}
function record(id: string, state: StatReview['state'], extra: Partial<StatReview> = {}): StatReview {
  return { id, projectId: 'p1', taskId: 't1', round: 1, agentId: 'a1', nodeId: 'a', state, timedOut: false, createdAt: from + 1000, finishedAt: from + 2000, ...extra }
}
const step = (name: StatStep['step'], at: number, extra: Partial<StatStep> = {}): StatStep => ({ at: from + at, step: name, taskId: 't1', projectId: 'p1', ...extra })
const row = (table: ReturnType<typeof statsTable>, metric: string) => table.rows.find(item => item.metric === metric)!

it('takes the lower middle and the nearest rank', () => {
  expect(median([4, 1, 3, 2])).toBe(2)
  expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(9)
  expect(median([])).toBeNull()
})

it('counts a shared review record once, however many computers hold it', () => {
  const shared = [record('r1', 'sent back'), record('r2', 'approved', { round: 2, finishedAt: from + 3000 }), record('r3', 'failed', { taskId: 't2', timedOut: true })]
  const table = statsTable([facts('a', { reviews: shared, tasks: [{ taskId: 't1', status: 'Done' }] }), facts('b', { reviews: shared.map(item => ({ ...item })) })], { by: 'computer' })
  expect(row(table, 'reviews').combined).toBe(2)
  expect(row(table, 'failed').combined).toBe(1)
  expect(row(table, 'timedOut').combined).toBe(1)
  expect(row(table, 'cleared').combined).toBe(1)
  expect(row(table, 'blockedNow').combined).toBe(0)
  expect(row(table, 'reviewedTwice').combined).toBe(1)
})

it('prefers the copy that has finishedAt, and puts a task in the column of its latest verdict', () => {
  const open = record('r1', 'sent back', { nodeId: 'a' })
  const done = record('r1', 'sent back', { nodeId: 'a', finishedAt: from + 5000 })
  const table = statsTable([facts('a', { reviews: [{ ...open, finishedAt: undefined }], tasks: [{ taskId: 't1', status: 'Backlog' }] }), facts('b', { reviews: [done] })], { by: 'computer' })
  expect(row(table, 'sentBack').combined).toBe(1)
  expect(row(table, 'blockedNow').values['a']).toBe(1)
  expect(row(table, 'blockedNow').values['b']).toBe(0)
})

it('tells a merge by the app from one by hand, once per task', () => {
  const merger = facts('a', { steps: [step('merge.merging', 100, { taskId: 't1' }), step('merge.blocked', 300, { taskId: 't1' }), step('merge.merged', 100, { taskId: 't2', app: true }), step('merge.merged', 100, { taskId: 't3' })] })
  const owner = facts('b', { steps: [step('task.pr_merged', 200, { taskId: 't1', mergedAt: from + 200 }), step('task.pr_merged', 400, { taskId: 't4', mergedAt: from + 400 }), step('task.pr_merged', 150, { taskId: 't2', mergedAt: from + 150 })] })
  const table = statsTable([merger, owner], { by: 'computer' })
  // t1 merged while the merger said merging, t2 by "Merged by", t3 after nothing ran; t4 by hand.
  expect(row(table, 'mergedByApp').combined).toBe(2)
  expect(row(table, 'mergedByHand').combined).toBe(2)
})

it('puts a merge in the range of the line that recorded it, not of mergedAt', () => {
  const inside = step('task.pr_merged', 100, { taskId: 't1', mergedAt: from - DAY })
  const outside = { ...step('task.pr_merged', 0, { taskId: 't2', mergedAt: from + 100 }), at: from - 5 * DAY }
  const table = statsTable([facts('a', { steps: [inside, outside] })], { by: 'computer' })
  expect(row(table, 'mergedByHand').combined).toBe(1)
})

it('pairs an end with the latest earlier start from any computer, and counts it in the column that logged the end', () => {
  const a = facts('a', { steps: [step('task.created', 0), step('task.started', 1000, { agentId: 'a1' }), step('task.run_finished', 5000, { ms: 4000, agentId: 'a1' }), step('task.finished', 6000)] })
  const b = facts('b', { steps: [step('task.approved', 7000), step('task.done', 9000)] })
  const table = statsTable([a, b], { by: 'computer', now: to })
  expect(row(table, 'waitToStart').combined).toEqual({ median: 1000, p90: 1000, n: 1 })
  expect(row(table, 'startToDone').values['b']).toEqual({ median: 8000, p90: 8000, n: 1 })
  expect(row(table, 'startToDone').values['a']).toBeNull()
  expect(row(table, 'inReview').values['b']).toEqual({ median: 3000, p90: 3000, n: 1 })
  expect(row(table, 'busyMs').n?.combined).toBe(1)
  expect(row(table, 'reviewToApproval').combined).toEqual({ median: 1000, p90: 1000, n: 1 })
  expect(row(table, 'approvalToDone').combined).toEqual({ median: 2000, p90: 2000, n: 1 })
  expect(table.agents[0]).toMatchObject({ id: 'a1', name: 'Ann', busyMs: 4000 })
})

it('reads a journal line only for an event the table counts', () => {
  expect(stepOf('{"ts":"2026-11-17T10:00:00.000Z","event":"task.done","taskId":"t","projectId":"p"}')).toMatchObject({ step: 'task.done', projectId: 'p' })
  expect(stepOf('{"ts":"2026-11-17T10:00:00.000Z","event":"merge.merged","taskId":"t","projectId":"p","msg":"Merged by Ann"}')?.app).toBe(true)
  expect(stepOf('{"ts":"2026-11-17T10:00:00.000Z","event":"check.finished","taskId":"t","data":{"durationMs":5}}')).toMatchObject({ projectId: '', ms: 5 })
  expect(stepOf('{"ts":"2026-11-17T10:00:00.000Z","event":"review.failed","taskId":"t"}')).toBeUndefined()
  expect(stepOf('{"event":"task.done","taskId"')).toBeUndefined()
})

it('keeps the lines of the self-repair score with their stuck time and who moved them', () => {
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"repair.retried","taskId":"t","projectId":"p","taskCode":"TASK-1","data":{"reason":"the review was cancelled","stuckMs":900000}}'))
    .toEqual({ at: Date.parse('2026-11-17T10:00:00.000Z'), event: 'repair.retried', taskId: 't', projectId: 'p', taskCode: 'TASK-1', reason: 'the review was cancelled', stuckMs: 900_000 })
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"repair.asked","taskId":"t","projectId":"p","data":{"reason":"checks failed","stuckMs":5,"asked":false}}')).toMatchObject({ asked: false, stuckMs: 5 })
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"task.sent_back","taskId":"t","projectId":"p","by":"computer:n1/coordinator:Claude","data":{"note":"x"}}')).toMatchObject({ event: 'task.sent_back', by: 'computer:n1/coordinator:Claude' })
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"health.no-reviewer","data":{"cause":"no reviewer reachable"}}')).toMatchObject({ taskId: '', projectId: '', reason: 'no reviewer reachable' })
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"task.merged_main","taskId":"t","projectId":"p"}')).toBeUndefined()
  expect(repairOf('{"ts":"2026-11-17T10:00:00.000Z","event":"merge.retried","taskId":"t","projectId":"p"}')).toBeUndefined()
  // A sent-back line is a step of the table and a line of the score.
  expect(stepOf('{"ts":"2026-11-17T10:00:00.000Z","event":"task.sent_back","taskId":"t","projectId":"p","by":"person:window"}')).toMatchObject({ step: 'task.sent_back', by: 'person:window' })
})

it('counts each recorded category once per send-back and keeps older reviews as unknown', () => {
  const reviews = [
    record('old', 'sent back'),
    record('categorized', 'sent back', { reasons: ['defect', 'own-tests', 'defect'] }),
    record('fallback', 'sent back', { reasons: ['other'] }),
    record('ok', 'approved', { reasons: ['defect'] }),
  ]
  const earlierCopies = reviews.map(({ reasons: _reasons, ...review }) => review)
  const table = statsTable([facts('a', { reviews: earlierCopies }), facts('b', { reviews }), facts('c', { reviews })], { by: 'computer' })
  for (const [reason, label] of [
    ['defect', 'defect'], ['own-tests', 'own tests'], ['other', 'other'], ['unknown', 'unknown'],
  ]) {
    expect(row(table, `sentBack:${reason}`)).toMatchObject({ label: `Sent back for: ${label}`, combined: 1, values: { a: 1, b: 0, c: 0 } })
  }
})
