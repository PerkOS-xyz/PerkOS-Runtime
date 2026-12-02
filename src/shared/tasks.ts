/**
 * How tasks wait for work on their own board and in other projects. Pure functions, for the
 * scheduler and the window alike.
 */
import type { Task } from './contract'

export const CLOSED_WITHOUT_MERGE = 'Closed without merge'

export function taskHasMergeTarget(task: Pick<Task, 'branch' | 'pr' | 'mergeRequest'>): boolean {
  return Boolean(task.branch || task.pr || task.mergeRequest?.pr)
}

export function taskSatisfiesWait(task: Pick<Task, 'status' | 'completion'>): boolean {
  return task.status === 'Done' && task.completion?.kind !== 'closed-without-merge'
}

/** Resolve the complete list atomically, never a prefix while typing. */
export function resolveTaskParents(text: string, board: readonly Pick<Task, 'id' | 'code' | 'parents'>[], taskId?: string): string[] {
  const waiters = taskId === undefined ? new Set<string>() : waitersOf(board, taskId)
  const parents: string[] = []
  for (const token of text.split(/[,\s]+/).filter(Boolean)) {
    const number = /^(?:TASK-)?(\d+)$/i.exec(token)?.[1]
    const code = number === undefined ? token : `TASK-${number}`
    const parent = number === undefined ? undefined : board.find(each => each.code?.toUpperCase() === code)
    if (parent === undefined) throw new Error(`${code} does not exist in this project.`)
    if (parent.id === taskId) throw new Error(`${code} cannot be blocked by itself.`)
    if (waiters.has(parent.id)) throw new Error(`${code} would create a cycle.`)
    if (!parents.includes(parent.id)) parents.push(parent.id)
  }
  return parents
}

/**
 * @param board - a project's full board, including finished prerequisites.
 * @param tasks - the cards whose waits should be returned.
 * @returns for each task, the waits that still block it.
 */
export function waitingFor(
  board: readonly (TaskBlocker & Pick<Task, 'parents' | 'deletedParents' | 'outsideWaits'>)[],
  tasks = board,
): Map<string, TaskBlocker[]> {
  const byId = new Map(board.map(task => [task.id, task]))
  return new Map(tasks.map(task => [task.id, waitingForTask(task, id => byId.get(id))]))
}

export type TaskBlocker = Pick<Task, 'id' | 'name' | 'status' | 'code' | 'completion'> & { deleted?: true }

export function waitingForTask(task: Pick<Task, 'parents' | 'deletedParents' | 'outsideWaits'>, find: (id: string) => TaskBlocker | undefined): TaskBlocker[] {
  return [
    ...(task.parents ?? []).flatMap((id): TaskBlocker[] => {
      const parent = find(id)
      if (parent !== undefined) return taskSatisfiesWait(parent) ? [] : [parent]
      const deleted = task.deletedParents?.find(each => each.id === id)
      return [{ ...(deleted ?? { id, name: 'Unavailable prerequisite' }), status: 'Backlog', deleted: true }]
    }),
    ...(task.outsideWaits ?? []).flatMap(({ projectId, taskId, label, status, blockedBy }): TaskBlocker[] => status === 'Done' && !blockedBy ? [] : [{
      id: `outside:${projectId}:${taskId}`, name: label, code: label,
      status: blockedBy === 'closed-without-merge' ? 'Done' : status === 'unknown' ? 'Backlog' : status,
      ...(blockedBy === 'closed-without-merge' ? { completion: { kind: blockedBy } } : {}),
      ...(blockedBy === 'deleted' ? { deleted: true } : {}),
    }]),
  ]
}

/**
 * @param board - a project's board.
 * @param taskId - one task.
 * @returns the tasks that wait for it, directly or through others: it cannot wait for any of them.
 */
export function waitersOf(board: readonly Pick<Task, 'id' | 'parents'>[], taskId: string): Set<string> {
  const found = new Set<string>()
  const queue = [taskId]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const task of board) {
      if (task.parents?.includes(current ?? '') === true && !found.has(task.id)) {
        found.add(task.id)
        queue.push(task.id)
      }
    }
  }
  return found
}

export function waitingLabel(tasks: readonly Omit<TaskBlocker, 'id'>[]): string {
  return `Waiting: ${tasks.map(task => `${task.code ?? task.name} (${task.deleted ? 'unavailable' : task.completion?.kind === 'closed-without-merge' ? CLOSED_WITHOUT_MERGE : task.status})`).join(', ')}`
}

type Split = Pick<Task, 'id' | 'name' | 'status' | 'code' | 'dispatchState' | 'splitInto' | 'error' | 'completion'>

/**
 * The parts of a task Sparky split that are still on the board. Splits made
 * before the parts were recorded name them in the task's note, by code.
 */
export function splitParts<T extends Split>(task: Split, board: readonly T[]): T[] {
  if (task.splitInto !== undefined) return board.filter(each => task.splitInto!.includes(each.id))
  const named = /^Split by Sparky into (.+)\.$/.exec(task.error ?? '')?.[1]?.split(', ') ?? []
  return board.filter(each => each.id !== task.id && (named.includes(each.code ?? '') || named.includes(each.name)))
}

/**
 * A split task is done through its parts: it stays stopped in Backlog while
 * they are worked on, and once every part still on the board is Done, so is
 * it, and whatever waited for it can start. One with no part left is the
 * person's to decide.
 * @returns the split tasks that are done now, with their parts.
 */
export function finishedSplits<T extends Split>(board: readonly T[]): Array<{ task: T; parts: T[] }> {
  return board.flatMap(task => {
    if (task.status !== 'Backlog' || task.dispatchState !== 'held') return []
    const parts = splitParts(task, board)
    return parts.length > 0 && parts.every(taskSatisfiesWait) ? [{ task, parts }] : []
  })
}

/** How a message names a task so the reader knows which one it is about: its code, then its name. */
export function taskLabel(task: Pick<Task, 'code' | 'name'>): string {
  return task.code === undefined || task.code === '' ? task.name : `${task.code} ${task.name}`
}

/** A pull request as a message names it, such as `PR #148`, from its address. */
export function pullLabel(url: string | undefined): string {
  const number = url === undefined ? undefined : /\/pull\/(\d+)/.exec(url)?.[1]
  return number === undefined ? '' : `PR #${number}`
}
