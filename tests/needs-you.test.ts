import { expect, it } from 'vitest'
import { needsYou } from '../src/shared/needs-you'
import type { CoordinationMessage, Task, TaskReview } from '../src/shared/contract'

const project = { id: 'p' }
const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id, projectId: 'p', code: 'TASK-1', name: id, prompt: '', status: 'Review', priority: 'Medium', createdAt: 1, updatedAt: 100, ...patch,
})
const question = (id: string, patch: Partial<CoordinationMessage> = {}): CoordinationMessage => ({
  id, kind: 'question', from: 'local', fromName: 'Sparky', to: 'person', text: 'Which option?', ts: 50, ...patch,
})
const merge = (state: string, reason?: string) => ({ state, reason, pr: 'https://github.com/o/r/pull/7' }) as NonNullable<Task['mergeRequest']>
const review = (patch: Partial<TaskReview>): TaskReview => ({ id: 'r', round: 1, ...patch }) as TaskReview

it('lists a retryable task once the project spends its daily repairs', () => {
  const stopped = task('stopped', { reviewNotice: 'Reviewer timed out.' })
  const now = Date.now()
  const recent = Array<number>(10).fill(now)
  const earlier = now - 25 * 60 * 60_000
  const repaired = (id: string, times: number[]) => task(id, {
    status: 'Done', repair: { version: 'v', count: 1, done: [], times, note: '' },
  })
  const board = [stopped, repaired('first', recent), repaired('second', [earlier, ...recent.slice(1)])]
  const reviewerProject = { ...project, review: 'reviewer' as const }
  expect(needsYou(reviewerProject, board)).toEqual([])
  expect(needsYou(reviewerProject, [...board, repaired('third', [now])])).toEqual([
    expect.objectContaining({ taskId: stopped.id, reason: 'Reviewer timed out', action: 'open' }),
  ])
})

it('lists person review, failed dispatch, conflicts, and manual merge decisions', () => {
  const board = [
    task('rounds', { reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }),
    task('large', { reviewNotice: 'Waiting for you: diff too large for every reviewer (70000 characters, 0 changed lines; the largest reviewer reads 4096 characters in all). Split the task or review it yourself.' }),
    task('conflict', { status: 'Backlog', conflicts: [{} as NonNullable<Task['conflicts']>[number]] }),
    task('failed', { status: 'Backlog', dispatchState: 'failed', error: 'Agent unavailable' }),
    task('ready', { dispatchState: 'awaiting_merge', mergeRequest: merge('ready') }),
    task('blocked', { mergeRequest: merge('blocked', 'Needs a manual merge on GitHub: destination changed') }),
    task('manual', { dispatchState: 'awaiting_merge', pr: 'https://github.com/o/r/pull/8', reviewNotice: 'Needs a manual merge on GitHub: destination changed' }),
    task('no-pr', { dispatchState: 'awaiting_merge', reviewNotice: 'Needs a manual merge on GitHub: destination changed' }),
    task('dismissed', { mergeRequest: merge('dismissed') }),
    task('review'),
  ]
  const items = needsYou(project, board)
  expect(items.find(item => item.taskId === 'blocked')?.pr).toBe('https://github.com/o/r/pull/7')
  expect(items.find(item => item.taskId === 'manual')?.pr).toBe('https://github.com/o/r/pull/8')
  expect(items.map(item => [item.taskId, item.reason, item.action])).toEqual([
    ['rounds', 'Stopped after 3 reviewer rounds', 'open'],
    ['large', 'Diff too large for every reviewer', 'open'],
    ['conflict', 'Changed on two computers', 'open'],
    ['failed', 'Stopped trying: Agent unavailable', 'open'],
    ['ready', 'Ready to merge', 'open'],
    ['blocked', 'Needs a manual merge on GitHub: destination changed', 'open-pull-request'],
    ['manual', 'Needs a manual merge on GitHub: destination changed', 'open-pull-request'],
    ['no-pr', 'Needs a manual merge on GitHub: destination changed', 'open'],
    ['dismissed', 'Merge dismissed', 'open'],
    ['review', 'Ready for your review', 'open'],
  ])
})

it('leaves out checks, reviewer and agent work, dependencies, automatic merges and old merge requests', () => {
  expect(needsYou({ ...project, selfRepair: false }, [
    task('checks', { reviewNotice: 'Waiting for checks on TASK-88' }),
    task('reviewer', { reviewAttempt: 'r', reviews: [review({ state: 'reviewing' })] }),
    task('available-reviewer', { reviewNotice: 'No reachable reviewer other than the author. Try again later.' }),
    task('updating', { reviewNotice: 'Computer is draining for an app update.' }),
    task('sizing', { reviewNotice: 'Waiting for you: change size before review. {"action":"split"}' }),
    task('review-in-transit', { reviewAttempt: 'new' }),
    task('merge-approved', { dispatchState: 'awaiting_merge', reviewNotice: 'Person decided.' }),
    task('merge-retry', { mergeRequest: merge('retry') }),
    task('queued', { dispatchState: 'queued' }),
    task('working', { dispatchState: 'working' }),
    task('merge', { mergeRequest: merge('merging') }),
    task('done', { status: 'Done', mergeRequest: merge('blocked') }),
    task('parent', { status: 'Backlog' }),
    task('dependent', { parents: ['parent'] }),
  ])).toEqual([])
})

it('leaves out a stale merge card while the owner merges, and lists it again on a fallback notice', () => {
  const merger = { ...project, merger: { nodeId: 'studio', agentId: 'a', name: 'Studio' } }
  const remote = task('remote', { dispatchState: 'awaiting_merge', approvalBy: 'reviewer', ownerNode: 'laptop', ownerName: 'Laptop', mergeRequest: merge('ready') })
  expect(needsYou(merger, [remote])).toEqual([])
  expect(needsYou(merger, [{ ...remote, reviewNotice: 'Waiting for you: GitHub is unavailable' }]).map(item => item.reason)).toEqual(['Ready to merge'])
})

it('joins questions to their task and attributes each waiting item to one computer', () => {
  const tasks = [task('own', { ownerNode: 'local' }), task('far', { ownerNode: 'studio' }), task('unassigned', { createdOn: 'studio' }), task('asked', { status: 'Backlog' })]
  const messages = [
    question('attached', { taskId: 'own', from: 'studio' }), question('standalone'),
    question('attached-only', { taskId: 'asked', from: 'studio' }),
    question('settled', { ok: true }), question('lead', { to: 'lead' }),
  ]
  const all = needsYou(project, tasks, messages)
  expect(all).toHaveLength(5)
  expect(all.find(item => item.taskId === 'own')).toMatchObject({ questionId: 'attached', ownerNode: 'local' })
  expect(all.find(item => item.questionId === 'standalone')).not.toHaveProperty('taskId')
  expect(needsYou(project, tasks, messages, { owner: 'local' }).map(item => item.questionId)).toEqual(['standalone', 'attached'])
  expect(needsYou(project, tasks, messages, { owner: 'studio' }).map(item => item.taskId)).toEqual(['asked', 'far', 'unassigned'])
})

it('leaves open questions about Done tasks for the coordinator', () => {
  expect(needsYou(project, [task('done', { status: 'Done' })], [question('open', { taskId: 'done' })])).toEqual([])
})

it('counts repeated open computer reports once and drops reports for recovered computers', () => {
  const messages = [
    question('one', { text: 'Mini has not answered for 30 minutes.', ts: 1 }),
    question('two', { text: 'Mini has not answered for 40 minutes.', ts: 2 }),
  ]
  expect(needsYou(project, [], messages)).toMatchObject([{ questionId: 'two', since: 1 }])
  expect(needsYou(project, [], messages, {
    computers: { computers: [{ name: 'Mini', state: 'online' }], here: 'Studio', now: Date.now() },
  })).toEqual([])
})

it('uses the latest status, latest review finish, or question time and falls back to updatedAt', () => {
  const reviews = [review({ round: 2, finishedAt: 30 }), review({ round: 1, finishedAt: 70 })]
  const notices = [question('later', { taskId: 'question', ts: 50 }), question('earlier', { taskId: 'question', ts: 40 })]
  expect(needsYou(project, [
    task('status', { statusAt: 35, reviews }),
    task('review', { statusAt: 20, reviews }),
    task('question', { statusAt: 20, reviews }),
    task('legacy', { reviews: [] }),
  ], notices).map(item => [item.taskId, item.since])).toEqual([
    ['review', 30], ['status', 35], ['question', 50], ['legacy', 100],
  ])
})
