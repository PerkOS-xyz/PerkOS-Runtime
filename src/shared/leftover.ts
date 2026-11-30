/**
 * What a task leaves on the computer that did it once it is over: a working folder (its worktree) and a local
 * branch. They pile up, one per task, unless something takes them away. This says what may go, and never lets go
 * of work that exists nowhere else: a branch is deleted only when its work was merged.
 */
import type { Task } from './contract'

/** How long a finished task keeps its folder, so nothing that still closes it is cut short. */
export const LEFTOVER_GRACE_MS = 10 * 60_000

export type Leftover =
  /** The task is still going, or only just finished. */
  | 'keep'
  /** The folder goes; the branch stays, since it may hold work that is nowhere else. */
  | 'folder'
  /** The work is in the base branch: the folder and the local branch go. */
  | 'folder and branch'

type Left = Pick<Task, 'status' | 'updatedAt'> & Partial<Pick<Task, 'proof' | 'mergeRequest' | 'reviewNotice'>>

/** @returns whether the task's work was merged into the base branch, as the app recorded it. */
export function wasMerged(task: Partial<Pick<Task, 'proof' | 'mergeRequest' | 'reviewNotice'>>): boolean {
  return task.mergeRequest?.mergedAt !== undefined
    || (task.proof ?? []).some(line => line.status === 'passed' && /^Merged\b/.test(line.label))
    || /^Merged by /.test(task.reviewNotice ?? '')
}

/**
 * @param task - the task a folder belongs to; undefined when the task was deleted.
 * @param now - the time, in milliseconds.
 * @param folderChangedAt - when the folder last changed, for a deleted task.
 * @param graceMs - time to keep eligible folders after completion or deletion.
 * @returns what of the task's folder and branch may go now.
 */
export function leftover(task: Left | undefined, now: number, folderChangedAt = 0, graceMs = LEFTOVER_GRACE_MS): Leftover {
  if (task === undefined) return graceMs === 0 || now - folderChangedAt >= graceMs ? 'folder' : 'keep'
  if (task.proof?.some(line => line.label === 'Work kept')) return 'keep'
  if (task.status !== 'Done' || (graceMs > 0 && now - task.updatedAt < graceMs)) return 'keep'
  return wasMerged(task) ? 'folder and branch' : 'folder'
}
