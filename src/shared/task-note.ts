import type { Task } from './contract'

export const EXACT_TASK_NOTE = 'tasks.noteExact'
export const SEND_TASK_NOTE_DRAFT = 'tasks.sendNoteExactDraft'
export const PENDING_TASK_NOTE = 'tasks.pendingNoteExact'
export const DISCARD_TASK_NOTE = 'tasks.discardNoteExact'

export interface PendingTaskNote {
  note: string
  revision: string
  requestId: string
}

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
