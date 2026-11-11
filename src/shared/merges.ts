import type { Project, Task } from './contract'
import { manualMergeLine } from './review'

/** The merge card's state for a task, or undefined when the task has no card. */
export function mergeCardState(project: Pick<Project, 'merger'>, task: Pick<Task, 'mergeRequest' | 'dispatchState'>): string | undefined {
  const request = task.mergeRequest
  if (!request || (!project.merger && !request.mergedBy) || (task.dispatchState !== 'awaiting_merge' && request.state !== 'merged')) return undefined
  return request.state
}

/**
 * The merges still open in a project, for the chat's tray: merged ones leave
 * it (Sparky says so in the chat), and those waiting for the person come first.
 */
export function pendingMerges<T extends Pick<Task, 'mergeRequest' | 'dispatchState'> & Partial<Pick<Task, 'reviewNotice'>>>(project: Pick<Project, 'merger'>, tasks: readonly T[]): T[] {
  const rank = (state: string | undefined): number => state === 'ready' ? 0 : state === 'blocked' ? 1 : 2
  // A merge that needs the person on GitHub says so on its card instead.
  return tasks.filter(task => { const state = mergeCardState(project, task); return state !== undefined && state !== 'merged' && manualMergeLine(task) === undefined })
    .sort((a, b) => rank(mergeCardState(project, a)) - rank(mergeCardState(project, b)))
}
