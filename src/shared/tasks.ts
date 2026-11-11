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
