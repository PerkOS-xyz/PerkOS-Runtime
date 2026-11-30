import type { Task } from './contract'

export const BOARD_VERSION = 1

export interface BoardSnapshot {
  type: 'tasks'
  projectId: string
  tasks: Task[]
  version?: typeof BOARD_VERSION
  revision?: number
  epoch?: string
}

export interface BoardDelta {
  type: 'tasks/delta'
  projectId: string
  version: typeof BOARD_VERSION
  revision: number
  /** The preceding published revision when several changes were coalesced. */
  baseRevision?: number
  epoch?: string
  added: Task[]
  removed: string[]
  changed: Array<{ id: string; fields: Partial<Task>; unset: Array<keyof Task> }>
}

/** Apply a delta to its preceding snapshot. Full boards also work with older senders. */
export function applyBoardEvent(before: BoardSnapshot | undefined, event: BoardSnapshot | BoardDelta): BoardSnapshot | undefined {
  if (event.type === 'tasks') return event
  const base = event.baseRevision ?? event.revision - 1
  if (event.version !== BOARD_VERSION || before?.projectId !== event.projectId || before.epoch !== event.epoch || before.revision !== base || event.revision <= base) return undefined
  const tasks = new Map(before.tasks.map(task => [task.id, task]))
  for (const id of event.removed) tasks.delete(id)
  for (const task of event.added) tasks.set(task.id, task)
  for (const { id, fields, unset } of event.changed) {
    const current = tasks.get(id)
    if (current === undefined) return undefined
    const task = { ...current, ...fields }
    for (const key of unset) Reflect.deleteProperty(task, key)
    tasks.set(id, task)
  }
  return {
    type: 'tasks', projectId: event.projectId, version: BOARD_VERSION, epoch: event.epoch, revision: event.revision,
    tasks: [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)),
  }
}
