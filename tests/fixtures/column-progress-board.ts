import type { Project, Task, TaskReview } from '../../src/shared/contract'

export const now = Date.UTC(2026, 10, 18, 17)
export const project: Project = {
  id: 'runtime', orgId: 'perkos', name: 'Runtime changes', goal: '', review: 'reviewer', autoRun: true, reviewLimit: 10,
  createdAt: 0, updatedAt: now, currentCycleId: 'current',
  cycles: [{ id: 'earlier', number: 1, startedAt: 0, closedAt: 1 }, { id: 'current', number: 2, startedAt: 1 }],
}
export const crews = [
  { nodeId: 'local', name: 'Mac Studio', short: 'Studio', local: true, offline: false, agents: [] },
  { nodeId: 'laptop', name: 'MacBook Pro', short: 'Laptop', local: false, offline: false, agents: [] },
  { nodeId: 'office', name: 'Office', short: 'Office', local: false, offline: true, agents: [] },
]
export function task(number: number, status: Task['status'], fields: Partial<Task> = {}): Task {
  return {
    id: String(number), projectId: project.id, cycleId: 'current', code: `TASK-${number}`, name: `Runtime task ${number}`,
    prompt: '', status, priority: 'Medium', createdAt: 0, updatedAt: now, statusAt: now - 60_000, ...fields,
  }
}
export function reviewing(number: number, state: TaskReview['state']): Task {
  return task(number, 'Review', { reviewAttempt: 'round', reviews: [{
    id: 'round', projectId: project.id, taskId: String(number), round: 1, agentId: 'reviewer', agentName: 'Reviewer',
    nodeId: 'laptop', nodeName: 'Laptop', state, note: '', source: '', createdAt: now - 60_000,
  }] })
}

export const board = [
  { task: task(107, 'In progress', { dispatchState: 'working' }), kind: 'working' },
  { task: task(109, 'In progress', { dispatchState: 'queued', ownerNode: 'laptop' }), kind: 'queued' },
  { task: task(110, 'In progress', { dispatchState: 'failed', error: 'Dispatch failed', ownerNode: 'office' }), kind: 'attention' },
  { task: reviewing(91, 'reviewing'), kind: 'reviewing' },
  { task: reviewing(92, 'queued'), kind: 'reviewing' },
  { task: task(93, 'Review', { reviewNotice: 'No reachable reviewer other than the author.' }), kind: 'waiting' },
  { task: task(134, 'Review', { reviewNotice: 'No reachable reviewer other than the author.' }), kind: 'waiting' },
  { task: task(135, 'Review'), kind: 'attention' },
  ...Array.from({ length: 5 }, (_, index) => ({
    task: task(140 + index, 'Review', { dispatchState: 'awaiting_merge', ...(index === 0 ? { reviewNotice: 'Running merge checks' } : {}) }),
    kind: 'merging',
  })),
]
export const tasks = [...board.map(entry => entry.task), task(150, 'Backlog'), task(151, 'Done'), task(1, 'Done', { cycleId: 'earlier', statusAt: 1 })]
