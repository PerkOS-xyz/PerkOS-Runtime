import { expect, it } from 'vitest'
import type { CoordinationMessage, Task } from '../src/shared/contract'
import { needsYou } from '../src/shared/needs-you'
import { digest, DIGEST_DAY_MS, taskReport } from '../src/shared/reports'

const task: Task = {
  id: 'task', code: 'TASK-1', projectId: 'project', name: 'Short title',
  status: 'Done', priority: 'Medium', prompt: 'Private prompt', result: 'Private result',
  createdAt: 1, updatedAt: 5,
}

it('uses the recorded merge time, then the passed merge proof, then task times', () => {
  const mergeRequest = { id: 'merge', head: 'head', pr: 'https://github.com/a/b/pull/1', summary: 'The change', state: 'merged', reason: '', mergedBy: 'Merger' }
  const proof: Task['proof'] = [
    { label: 'Merged', status: 'passed', at: 3, note: 'Private proof note' },
    { label: 'Merged', status: 'failed', at: 4 },
  ]
  expect(taskReport({ ...task, proof, mergeRequest: { ...mergeRequest, mergedAt: 2 } })).toEqual({
    taskId: task.id, code: task.code, name: task.name, summary: mergeRequest.summary, pr: mergeRequest.pr, at: 2, by: 'Merger',
  })
  expect(taskReport({ ...task, proof, mergeRequest }).at).toBe(3)
  expect(taskReport({ ...task, statusAt: 4 }).at).toBe(4)
  expect(taskReport(task).at).toBe(5)
})

it('flattens and bounds the change summary', () => {
  const report = taskReport({ ...task, changeSummary: '  New\n\ttext ' + 'a'.repeat(600) })
  expect(report.summary).toHaveLength(300)
  expect(report.summary).toMatch(/^New text a+…$/)
  expect(taskReport(task).summary).toBe(task.name)
})

const project = { id: 'project', name: 'Runtime' }
const mergeRequest = { id: 'merge', head: 'head', pr: 'https://github.com/a/b/pull/1', summary: 'The change', state: 'merged', reason: '' }

it('uses recorded completion times and excludes unfinished pull requests', () => {
  const tasks: Task[] = [
    { ...task, id: 'actual', updatedAt: 99, mergeRequest: { ...mergeRequest, mergedAt: 11 } },
    { ...task, id: 'proof', pr: mergeRequest.pr, updatedAt: 99, proof: [{ label: 'Merged', status: 'passed', at: 15, note: 'PRIVATE' }] },
    { ...task, id: 'local', statusAt: 20 },
    { ...task, id: 'old', statusAt: 10 },
    { ...task, id: 'future', statusAt: 21 },
    { ...task, id: 'open', pr: mergeRequest.pr, statusAt: 16 },
  ]
  const summary = digest({ project, tasks, messages: [], since: 10, until: 20 })
  expect(summary?.merged.map(report => [report.taskId, report.at])).toEqual([['local', 20], ['proof', 15], ['actual', 11]])
  expect(summary?.mergedCount).toBe(3)
  expect(JSON.stringify(summary)).not.toMatch(/private/i)
})

it('limits lists, reports stages and uses the same attention rule', () => {
  const tasks: Task[] = [
    { ...task, id: 'queued', status: 'In progress', dispatchState: 'queued', agentName: 'Builder', ownerName: 'Studio' },
    { ...task, id: 'building', status: 'In progress', dispatchState: 'working' },
    { ...task, id: 'review', status: 'Review', reviewNotice: 'Waiting for checks on abc' },
    { ...task, id: 'merging', status: 'Review', dispatchState: 'awaiting_merge' },
    { ...task, id: 'attention', status: 'Review', reviewNotice: 'Diff too large for every reviewer' },
    ...Array.from({ length: 24 }, (_, i): Task => ({ ...task, id: 'done' + i, statusAt: 20 + i })),
    ...Array.from({ length: 24 }, (_, i): Task => ({ ...task, id: 'run' + i, status: 'In progress' })),
  ]
  const summary = digest({ project, tasks, messages: [], since: 1, until: 100 })
  expect(summary?.merged).toHaveLength(20)
  expect(summary?.running).toHaveLength(20)
  expect(summary?.mergedCount).toBe(24)
  expect(summary?.runningCount).toBe(28)
  expect(summary?.running.slice(0, 4).map(item => item.stage)).toEqual(['queued', 'building', 'in review', 'merging'])
  expect(summary?.running[0]).toMatchObject({ agent: 'Builder', computer: 'Studio' })
  expect(summary?.needsYou).toEqual(needsYou(project, tasks))
})

it('omits free-form details, caps the range and returns nothing for an empty project', () => {
  const until = 10 * DIGEST_DAY_MS
  const tasks: Task[] = [
    { ...task, id: 'old', statusAt: until - 8 * DIGEST_DAY_MS },
    { ...task, id: 'review', status: 'Review', code: 'TASK-' + '9'.repeat(160), reviewNotice: 'The reviewer asks you to decide (security): PRIVATE REVIEW' },
  ]
  const messages: CoordinationMessage[] = [{ id: 'q', kind: 'question', to: 'person', from: 'n', fromName: 'Studio', text: 'PRIVATE QUESTION', ts: 1 }]
  const input = { project: { ...project, name: 'Runtime\n' + 'x'.repeat(500) }, tasks, messages, since: 0, until }
  const summary = digest(input)!
  expect(summary.since).toBe(until - 7 * DIGEST_DAY_MS)
  expect(summary.mergedCount).toBe(0)
  expect(summary.needsYou).toEqual(needsYou(project, tasks, messages, { publicReasons: true }))
  expect(summary.text.length).toBeLessThanOrEqual(240)
  expect(summary.text).not.toContain('\n')
  expect(JSON.stringify(summary)).not.toContain('PRIVATE')
  expect(digest({ ...input, tasks: [], messages: [] })).toBeUndefined()
})
