import type { Task } from './contract'

export const EXACT_TASK_NOTE = 'tasks.noteExact'

export interface TaskNoteReceipt {
  status: 'recorded'
  noteId: string
  at: number
}

export function taskNoteRevision(task: Task | undefined): string | undefined {
  if (task?.status !== 'In progress' || task.dispatchState !== 'working' || !task.attempt || !task.ownerNode) return undefined
  return JSON.stringify([
    task.projectId, task.id, task.ownerNode, task.ownerCounter ?? 0, task.attempt.runId,
    task.attempt.attemptId, task.attempt.agentId, task.agentId,
  ])
}
