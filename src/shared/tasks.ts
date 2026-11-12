/**
 * How the tasks of one board wait for each other. Pure functions, for the
 * scheduler and the window alike.
 */
import type { Task } from './contract'

/**
 * @param board - a project's board.
 * @returns for each task, the tasks it waits for that are not Done yet. A task deleted since does not hold anything up.
 */
export function waitingFor(board: readonly Pick<Task, 'id' | 'name' | 'status' | 'code' | 'parents'>[]): Map<string, Array<Pick<Task, 'id' | 'name' | 'status' | 'code'>>> {
  const byId = new Map(board.map(task => [task.id, task]))
  return new Map(board.map(task => [task.id, (task.parents ?? []).flatMap(id => {
    const parent = byId.get(id)
    return parent === undefined || parent.status === 'Done' ? [] : [parent]
  })]))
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

export function waitingLabel(tasks: readonly Pick<Task, 'code' | 'name' | 'status'>[]): string {
  return `Waiting: ${tasks.map(task => `${task.code ?? task.name} (${task.status})`).join(', ')}`
}

type Split = Pick<Task, 'id' | 'name' | 'status' | 'code' | 'dispatchState' | 'splitInto' | 'error'>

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
    return parts.length > 0 && parts.every(part => part.status === 'Done') ? [{ task, parts }] : []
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
