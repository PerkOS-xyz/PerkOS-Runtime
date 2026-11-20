import { expect, it } from 'vitest'
import { builderIdleText, explainBuilderIdle, waitingGroupText } from '../src/shared/builder-idle'
import type { Task } from '../src/shared/contract'
import { CHECKS_WITHOUT_CHANGE } from '../src/shared/review-exits'

const project = { id: 'runtime' }
const computer = { id: 'studio', online: true, used: 3, allowed: 8, queued: 0 }
const blockedAt = new Date(2026, 10, 20, 14, 55).getTime()
const task = (i: number, changes: Partial<Task> = {}): Task => ({
  id: String(i), code: `TASK-${i}`, projectId: project.id, ownerNode: computer.id,
  name: `Task ${i}`, prompt: '', priority: 'Medium', status: 'Review', createdAt: 0, updatedAt: 0, ...changes,
})
const tasks = [
  ...Array.from({ length: 6 }, (_, i) => task(309 + i, { dispatchState: 'awaiting_merge' })),
  ...Array.from({ length: 2 }, (_, i) => task(315 + i, {
    dispatchState: 'awaiting_merge',
    mergeRequest: {
      id: String(i), head: 'head', pr: '', summary: '', state: 'blocked', reason: CHECKS_WITHOUT_CHANGE,
      checksWithout: { key: 'tests', base: 'main', checks: ['Tests'], firstError: '', at: blockedAt },
    },
  })),
  task(317), task(318),
  ...Array.from({ length: 5 }, (_, i) => task(319 + i, { status: 'Backlog', parents: ['309'] })),
  task(324, { status: 'Done' }),
  task(326, { reviewNotice: 'Merged by Sparky' }),
]

it('counts each open card once and orders the groups by size', () => {
  const answer = explainBuilderIdle([{ project, tasks }], [computer], computer.id)!
  expect(answer.waitingGroups).toEqual([
    { kind: 'merge', count: 6, taskIds: ['309', '310', '311', '312', '313', '314'] },
    { kind: 'parent', count: 5, taskIds: ['319', '320', '321', '322', '323'], parents: ['TASK-309'] },
    { kind: 'person', count: 2, taskIds: ['317', '318'] },
    { kind: 'retry', count: 2, taskIds: ['315', '316'], retryAt: blockedAt + 600_000 },
  ])
  expect(builderIdleText(answer)).toBe(`Nothing is ready to build. 6 wait for their merge, 5 wait for TASK-309, 2 wait for you, ${waitingGroupText(answer.waitingGroups[3]!)}.`)
  expect(waitingGroupText(answer.waitingGroups[3]!)).toMatch(/^2 retry merge checks at /)
})

it('suppresses the explanation when a build is ready or the only free computer has queued work', () => {
  const board = [{ project, tasks }]
  expect(explainBuilderIdle([{ project, tasks: [...tasks, task(325, { status: 'Backlog', parents: ['324'] })] }], [computer], computer.id)).toBeUndefined()
  expect(explainBuilderIdle(board, [{ ...computer, queued: 1 }], computer.id)).toBeUndefined()
  expect(explainBuilderIdle(board, [{ ...computer, online: false }], computer.id)).toBeUndefined()
  expect(explainBuilderIdle(board, [{ ...computer, used: 8 }], computer.id)).toBeUndefined()
  expect(explainBuilderIdle([{ project, tasks: [...tasks, task(325, { status: 'In progress', dispatchState: 'queued' })] }], [computer], computer.id)).toBeUndefined()
})

it('uses the recorded time for an untouched-test retry and leaves exhausted retries with the person', () => {
  const retry = task(330, {
    approvalBy: 'reviewer', dispatchState: 'awaiting_merge', reviewNoticeAt: blockedAt,
    reviewNotice: 'Merge checks failed in tests this task did not change: tests/flaky.test.ts',
  })
  const available = [{ project: { ...project, selfRepair: false }, tasks: [retry] }]
  expect(explainBuilderIdle(available, [computer], computer.id)?.waitingGroups).toEqual([
    { kind: 'retry', count: 1, taskIds: ['330'], retryAt: blockedAt + 15 * 60_000 },
  ])
  retry.mergeAgain = { tries: 3, at: blockedAt }
  retry.reviewNotice = retry.reviewNotice?.replace('failed in tests', 'keep failing in tests')
  expect(explainBuilderIdle(available, [computer], computer.id)?.waitingGroups).toEqual([
    { kind: 'person', count: 1, taskIds: ['330'] },
  ])
})
