import { expect, it } from 'vitest'
import {
  cellTitle, idleSince, inProgressDetails, inProgressLabel, inProgressLine, isIdle, MoveLog, reviewDetails, reviewLabel, reviewLine, settledWord,
} from '../src/shared/column-progress'
import type { CoreEvent, ReviewRecord, Task } from '../src/shared/contract'

import { needsYou } from '../src/shared/needs-you'
import { detailsCrews, detailsProject as project, detailsTasks, now as fixtureNow, task as fixtureTask } from './fixtures/column-progress-board'

const minute = 60_000
const now = 100 * minute
const task = (id: string, fields: Partial<Task> = {}): Task => ({
  id, projectId: 'project', name: id, prompt: '', status: 'In progress', priority: 'Medium',
  createdAt: 0, updatedAt: now, ...fields,
})
const review = (state: ReviewRecord['state'], createdAt: number, finishedAt?: number): ReviewRecord => ({
  id: 'round', projectId: 'project', taskId: 'review', round: 1, agentId: 'reviewer', agentName: 'Reviewer',
  nodeId: 'studio', nodeName: 'Studio', state, note: '', source: '', prompt: '', createdAt, finishedAt,
})
const computer = (nodeId: string, local = false, offline = false) => ({ nodeId, short: nodeId, local, offline })
const attention = {
  taskId: 'ask', projectId: 'project', name: 'ask', reason: 'Approve the change', since: now,
  action: 'open' as const,
}
const base = { project: {}, states: new Map(), needsYou: [] }

it('groups cards in crews order, then unknown owners, with review and merge activity on the executing computers', () => {
  const tasks = [
    task('ask', { code: 'TASK-1', statusAt: now - minute }),
    task('queued'), task('run'), task('remote', { ownerNode: 'studio', dispatchState: 'working' }),
    task('unknown', { ownerNode: 'old', ownerName: "Sam's Laptop" }),
    task('review', { status: 'Review', reviewAttempt: 'round', reviews: [review('reviewing', now)] }),
    task('owner merge', { status: 'Review', dispatchState: 'awaiting_merge', ownerNode: 'local', approvalBy: 'reviewer', reviewNotice: 'Running merge checks' }),
    task('project merge', { status: 'Review', dispatchState: 'awaiting_merge' }),
    task('stopped', { status: 'Review', dispatchState: 'awaiting_merge', reviewNotice: 'Merge stopped by the person.' }),
  ]
  const groups = inProgressLine({
    ...base, project: { merger: { nodeId: 'studio', agentId: 'merger', name: 'Merger' } }, tasks,
    states: new Map([['ask', { kind: 'attention', label: 'needs you' }]]), needsYou: [attention],
    runs: [{ taskId: 'run', state: 'working' }],
    computers: [computer('local', true), computer('studio'), computer('empty')],
  })
  expect(groups.map(group => group.short)).toEqual(['local', 'studio', 'empty', 'Laptop'])
  expect(groups[0]!.cells.map(cell => [cell.task.id, cell.state])).toEqual([
    ['run', 'moving'], ['ask', 'you'], ['queued', 'waiting'],
  ])
  expect(cellTitle(groups[0]!.cells[1]!, now)).toBe('TASK-1 ask · Approve the change · 1m')
  expect(groups[0]!.dots.map(dot => [dot.task.id, dot.state])).toEqual([['owner merge', 'running']])
  expect(groups[1]!.dots.map(dot => [dot.kind, dot.state])).toEqual([['review', 'running'], ['merge', 'queued']])
  expect(groups[2]!.cells).toEqual([])
})

it('seeds idle from the newest completion and resets the clock when a computer becomes empty again', () => {
  const tasks = [task('done', { status: 'Done', statusAt: now - 5 * minute, ownerNode: 'studio',
    reviews: [review('approved', now - 6 * minute, now - 2 * minute)] })]
  const groups = inProgressLine({ ...base, tasks, runs: [], computers: [computer('studio'), computer('offline', false, true)] })
  const times = idleSince(new Map(), groups, tasks, now)
  expect(times.get('studio')).toBe(now - 2 * minute)
  expect(isIdle(groups[0]!, times, now + minute - 1)).toBe(false)
  expect(isIdle(groups[0]!, times, now + minute)).toBe(true)
  expect(isIdle(groups[1]!, times, now + 10 * minute)).toBe(false)
  expect(inProgressLabel(groups, times, now + minute)).toContain('waiting for you, idle')
  const offline = groups.map(group => ({ ...group, offline: true }))
  const interrupted = idleSince(times, offline, tasks, now + minute)
  expect(idleSince(interrupted, groups, tasks, now + 2 * minute).get('studio')).toBe(now + 2 * minute)
  expect(settledWord(now, now + 19_999)).toBe(false)
  expect(settledWord(now, now + 20_000)).toBe(true)
})

it('uses the scheduler limits, orders both queues, and describes who can move the cards', () => {
  const tasks = [
    task('ask', { status: 'Review' }), task('queued', { status: 'Review' }),
    task('review', { status: 'Review', reviewAttempt: 'round', reviews: [review('reviewing', now)] }),
    task('merge wait', { status: 'Review', dispatchState: 'awaiting_merge' }),
    task('merge run', { status: 'Review', dispatchState: 'awaiting_merge', reviewNotice: 'Running merge checks' }),
  ]
  const input = { ...base, tasks, needsYou: [attention] }
  const line = reviewLine({ ...input, project: { autoRun: true, reviewLimit: 2 } })
  expect(line.review.map(cell => cell.state)).toEqual(['moving', 'waiting', 'you'])
  expect(line.merge.map(cell => cell.state)).toEqual(['moving', 'waiting'])
  expect(line.over.map(cell => cell.task.id)).toEqual(['ask'])
  expect(line).toMatchObject({ held: true, why: 'review', room: 0, caption: 'REVIEW 3/2 · MERGE 2/4' })
  expect(reviewLabel(line)).toBe('Review, 3 of 2 places taken, new tasks wait. 1 being reviewed, 1 waiting for a reviewer, 1 waiting for you. Merge, 2 of 4.')
  expect(reviewLine({ ...input, project: { reviewLimit: 2 } }).held).toBe(false)
  expect(reviewLine({ ...input, project: { autoRun: true, reviewLimit: 0 } })).toMatchObject({
    held: false, room: 0, over: [], oneLeft: false, caption: 'REVIEW 3 · MERGE 2',
  })
  expect(reviewLine({ ...input, tasks: tasks.slice(3), project: { autoRun: true, reviewLimit: 1 } }))
    .toMatchObject({ held: true, why: 'merge', room: 1, oneLeft: true })
})

function event(taskId: string, milestone: Extract<CoreEvent, { type: 'task/milestone' }>['milestone'], at: number): CoreEvent {
  return { type: 'task/milestone', projectId: 'project', taskId, milestone, at }
}

it('combines seeds and live events, counts repeated moves per task, and remembers activity after expiry', () => {
  const log = new MoveLog('project')
  const tasks = [
    task('builder', { statusAt: now - 5 * minute }),
    task('review', { status: 'Review', statusAt: now - 20 * minute, reviews: [
      review('sent back', now - 15 * minute, now - 13 * minute), review('queued', now - 10 * minute),
    ] }),
    task('done', { status: 'Done', statusAt: now - 2 * minute }),
  ]
  log.seed(tasks, now)
  log.seed(tasks, now)
  log.add({ type: 'node/event', nodeId: 'studio', event: event('review', 'finished', now - 10 * minute + 20_000) })
  log.add(event('review', 'finished', now - 9 * minute))
  log.add(event('ignored', 'approved', now))
  expect(log.counts(now)).toEqual({
    started: { moves: 1, tasks: 1 }, toReview: { moves: 3, tasks: 1 },
    back: { moves: 1, tasks: 1 }, done: { moves: 1, tasks: 1 },
  })
  expect(log.still('In progress', now + 42 * minute)).toBe(false)
  expect(log.still('In progress', now + 43 * minute)).toBe(true)
  expect(log.still('Review', now + 27 * minute, minute)).toBe(false)
  expect(log.still('Review', now + 28 * minute, minute)).toBe(true)
  expect(log.counts(now + 61 * minute).done.moves).toBe(0)
  expect(log.still('Review', now + 61 * minute)).toBe(true)
  expect(new MoveLog('project').still('Review', now)).toBe(false)
})

it('does not revive an expired move when a nearby duplicate arrives after the hour boundary', () => {
  const log = new MoveLog('project')
  log.add(event('one', 'started', now - 60 * minute - 1))
  log.counts(now)
  log.add(event('one', 'started', now - 60 * minute + 1))
  expect(log.counts(now).started).toEqual({ moves: 0, tasks: 0 })
})

it('explains cards, activity, and why an idle computer has no work', () => {
  const input = { project, tasks: detailsTasks.filter(task => task.code !== 'TASK-109'), computers: detailsCrews, runs: [],
    states: new Map([['122', { kind: 'working', label: 'Building' }]]), needsYou: needsYou(project, detailsTasks) }
  const details = inProgressDetails(input, fixtureNow)
  const mini = details.computers.find(computer => computer.nodeId === 'mini')
  expect(mini?.cells.map(cell => cell.task.code)).toEqual(['TASK-122', 'TASK-124'])
  expect(mini?.cells[0]).toMatchObject({ reason: 'Building', age: '2m' })
  expect(mini?.dots).toMatchObject([{ task: { code: 'TASK-73' }, kind: 'merge', state: 'running' }])
  expect(details.computers.find(computer => computer.nodeId === 'office')?.cells[0]?.reason)
    .toBe(input.needsYou.find(item => item.taskId === '110')?.reason)
  const idleReason = (result: typeof details) => result.computers.find(computer => computer.nodeId === 'idle')?.idleReason
  expect(idleReason(details)).toBe('TASK-124 waits on its own computer: a task runs where its agent is')
  expect(idleReason(inProgressDetails({ ...input, project: { ...project, reviewLimit: 5 } }, fixtureNow)))
    .toBe('New tasks do not start while Review is at its limit')
  expect(idleReason(inProgressDetails({ ...input, tasks: [] }, fixtureNow))).toBe('Nothing ready for it in Backlog')
  expect(details.oldest?.code).toBe('TASK-124')
})

it('orders Review groups and counts completions by their finishing computer and time', () => {
  const input = { project, tasks: [...detailsTasks, fixtureTask(156, 'Review', { statusAt: undefined })],
    states: new Map(), needsYou: needsYou(project, detailsTasks) }
  const details = reviewDetails({ ...input, tasks: detailsTasks }, fixtureNow)
  expect(details.groups.map(group => group.label)).toEqual([
    'Needs you', 'Being reviewed', 'Waiting for a reviewer', 'Merging', 'Waiting to merge',
  ])
  expect(details.freePlaces).toBe(5)
  expect(reviewDetails(input, fixtureNow).oldest?.code).toBe('TASK-73')
  expect(details.reviews.map(({ nodeId, count }) => [nodeId, count])).toEqual([['mini', 2], ['laptop', 1]])
  expect(inProgressDetails({ ...input, computers: detailsCrews, runs: [] }, fixtureNow).reviews).toEqual(details.reviews)
})
