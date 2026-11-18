import { expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { taskReport } from '../src/shared/reports'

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
