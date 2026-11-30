import { expect, it } from 'vitest'
import { needsYou } from '../src/shared/needs-you'
import { waitingNotice } from '../src/main/notices'
import type { CoordinationMessage, Task, TaskReview } from '../src/shared/contract'
import { FOLDER_WAIT_SUFFIX } from '../src/shared/projects-across-nodes'
import { CHECKS_WITHOUT_CHANGE, FILE_SCOPE_NOTICE, MERGE_CARD_CONFLICT, MERGE_TURN_WAITING, PERSON_SENT_BACK, PERSON_STOPPED } from '../src/shared/review-exits'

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
  expect(needsYou(project, board)).toEqual([])
  expect(needsYou(project, [...board, repaired('third', [now])])).toEqual([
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

it.each([
  ['stopped', { reviewNotice: 'Review stopped.' }, 'Review stopped', 'review'],
  ['failed', { status: 'Backlog', dispatchState: 'failed', error: 'No model answered' }, 'Stopped trying: No model answered', 'stopped'],
  ['held', { status: 'Backlog', dispatchState: 'held', error: 'The agent changed' }, 'Held: The agent changed', 'stopped'],
] as const)('lists a %s blocker first and counts each unfinished task behind it once', (_kind, patch, reason, noticeKind) => {
  const blocker = task('blocker', { code: 'TASK-7', statusAt: 100, ...patch })
  const older = task('older', { statusAt: 10 })
  const waits = [
    task('first', { status: 'Backlog', parents: [blocker.id] }),
    task('second', { status: 'Backlog', parents: [blocker.id, 'first'] }),
    task('third', { status: 'Backlog', parents: ['second'] }),
    task('fourth', { status: 'Backlog', parents: ['third'] }),
    task('done', { status: 'Done', parents: [blocker.id] }),
    task('free', { status: 'Backlog', parents: ['done'] }),
  ]
  const board = [older, blocker, ...waits]
  expect(needsYou(project, board, [], { includeHeld: true }).map(item => [item.taskId, item.reason, item.waitingTasks])).toEqual([
    ['blocker', `${reason} · 4 tasks wait behind it`, 4], ['older', 'Ready for your review', undefined],
  ])
  const input = { projectId: 'p', projectName: 'Project', self: 'local', hub: true, messages: [] }
  expect(waitingNotice({ ...input, tasks: board })).toMatchObject({
    taskIds: ['blocker', 'older'], items: [{ id: 'blocker', kind: noticeKind }, { id: 'older', kind: 'review' }],
    notice: { body: 'TASK-7 blocker · 4 tasks wait behind it.' },
  })
  expect(waitingNotice({ ...input, tasks: [blocker, waits[0]!] }).notice?.body).toBe(`${reason} · 1 task waits behind it`)
})

it('includes holds without dependents and keeps a split with live parts out of the notices', () => {
  const held = task('held', { status: 'Backlog', dispatchState: 'held', error: 'The agent changed' })
  const split = task('split', { status: 'Backlog', dispatchState: 'held', splitInto: ['part'] })
  const tasks = [held, split, task('part', { status: 'Backlog' })]
  const input = { projectId: 'p', projectName: 'Project', self: 'local', hub: true, messages: [], tasks }
  expect(waitingNotice(input)).toMatchObject({ count: 1, taskIds: ['held'], notice: { body: 'Held: The agent changed' } })
  expect(needsYou(project, tasks, [], { includeHeld: true, publicReasons: true })[0]?.reason).toBe('Task held')
  expect(needsYou(project, tasks)).toEqual([])
  expect(needsYou(project, tasks, [question('hold-question', { taskId: held.id })])).toMatchObject([
    { taskId: held.id, questionId: 'hold-question', reason: 'Which option?' },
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

it('counts a ready merge only when it still needs a person to accept it', () => {
  const ready = task('ready', {
    dispatchState: 'awaiting_merge', reviewNotice: 'Approved by the person.', approvalBy: 'person', approvedHead: 'head',
    mergeRequest: { ...merge('ready'), head: 'head' },
  })
  expect(needsYou({ ...project, mergeAfterApproval: true }, [ready])).toEqual([])
  expect(needsYou(project, [ready]).map(item => item.reason)).toEqual(['Ready to merge'])
})

it('counts only the task that can act on a decision and includes the work it holds up', () => {
  const tasks = [
    task('ask', { status: 'Backlog' }),
    task('blocked', { status: 'Backlog', parents: ['ask'], dispatchState: 'held', error: FILE_SCOPE_NOTICE + 'Add tests.' }),
    task('nested', { status: 'Backlog', parents: ['ask', 'blocked'] }),
    task('done', { status: 'Done', parents: ['ask'] }),
    task('scope', { status: 'Backlog', dispatchState: 'held', error: FILE_SCOPE_NOTICE + 'Add tests.' }),
    task('stopped', { status: 'Backlog', dispatchState: 'held', reviewNotice: PERSON_STOPPED }),
    task('sent-back', { status: 'Backlog', reviewNotice: PERSON_SENT_BACK }),
    task('setup', { status: 'Backlog', waitNotice: 'This computer has no checked folder.' + FOLDER_WAIT_SUFFIX }),
    task('busy', { reviewNotice: PERSON_SENT_BACK, dispatchState: 'working' }),
    task('in-flight', { reviewNotice: 'Stopped after 3 reviewer rounds.' }),
    task('queued', { status: 'Backlog', waitNotice: 'Waits: every builder slot is taken (2 of 2 working)' }),
    task('merge-turn', { dispatchState: 'awaiting_merge', reviewNotice: MERGE_TURN_WAITING }),
    task('merge-retry', { dispatchState: 'awaiting_merge', mergeRequest: merge('blocked', CHECKS_WITHOUT_CHANGE) }),
    task('reviewing', { reviewAttempt: 'r', reviews: [review({ state: 'reviewing' })] }),
    task('rethinking', { reviewNotice: 'Sparky is rethinking this task after two send-backs.' }),
    task('merge-conflict', {
      dispatchState: 'awaiting_merge', approvalBy: 'person', mergeRequest: { ...merge('blocked', MERGE_CARD_CONFLICT), head: 'head' },
      approvedHead: 'head', pr: 'https://github.com/o/r/pull/7', agentId: 'builder', worktree: '/task', pushRepo: 'o/r', branch: 'task',
    }),
  ]
  const messages = ['ask', 'blocked', 'queued', 'busy', 'merge-turn', 'merge-retry', 'reviewing', 'rethinking', 'merge-conflict']
    .map(id => question(id, { taskId: id }))
  const items = needsYou(project, tasks, messages, { activeIds: new Set(['in-flight']) })
  expect(items.map(item => item.taskId)).toEqual(['ask', 'scope', 'stopped', 'sent-back', 'setup'])
  expect(items[0]).toMatchObject({ questionId: 'ask', waitingTasks: 2, reason: 'Which option? · 2 tasks wait behind it' })
  expect(needsYou({ ...project, selfRepair: false }, [tasks.at(-1)!]).map(item => item.taskId)).toEqual(['merge-conflict'])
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
