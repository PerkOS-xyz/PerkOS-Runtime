import type { Context } from '@deepseek-ai/cordis'
import type { Task } from '../../shared/contract'
import { projectScope, TASK } from './board'
import type { BoardPass, PassWrite } from './projects'

/** Resolve the live task, distinguishing a deleted task from an unavailable project. */
export function outsideWaitTarget(boards: BoardPass, wait: NonNullable<Task['outsideWaits']>[number]): Task | 'unknown' | undefined {
  const board = boards.get(wait.projectId)
  return board ? board.byId.get(wait.taskId) : 'unknown'
}

export function outsideWaitState(target: Task | 'unknown' | undefined): Pick<NonNullable<Task['outsideWaits']>[number], 'status' | 'blockedBy'> {
  if (target === undefined) return { status: 'unknown', blockedBy: 'deleted' }
  if (target === 'unknown') return { status: 'unknown' }
  if (target.completion?.kind === 'closed-without-merge') return { status: 'unknown', blockedBy: 'closed-without-merge' }
  return { status: target.status }
}

export function watchOutsideWaits(ctx: Context): void {
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        // Reads and writes are synchronous, so timer passes cannot overlap.
        const ownerNode = ctx.nodes.self().id
        const boards = ctx.projects.boardSnapshot()
        const writes: PassWrite[] = []
        const completions: Array<{ task: Task; label: string }> = []
        for (const [projectId, { tasks }] of boards) {
          for (const task of tasks) {
            if (task.ownerNode !== ownerNode || task.status === 'Done' || !task.outsideWaits?.length) continue
            const previous = task.outsideWaits
            let completedLabel: string | undefined
            const outsideWaits = previous.map(wait => {
              const target = outsideWaitTarget(boards, wait)
              if (target === undefined && wait.status === 'Done') return wait
              const { status, blockedBy } = outsideWaitState(target)
              if (status === wait.status && blockedBy === wait.blockedBy) return wait
              if (status === 'Done') completedLabel = wait.label
              return { ...wait, status, blockedBy }
            })
            if (outsideWaits.every((wait, index) => wait === previous[index])) continue
            writes.push({ scope: projectScope(projectId), entity: TASK, id: task.id, fields: { outsideWaits } })
            if (completedLabel !== undefined && outsideWaits.every(wait => wait.status === 'Done')) {
              completions.push({ task, label: completedLabel })
            }
          }
        }
        ctx.projects.writePass(writes)
        for (const { task, label } of completions) {
          ctx.log.write('info', 'task.outside_wait_done', { projectId: task.projectId, taskId: task.id, taskCode: task.code, data: { label } })
        }
      } catch (error) {
        ctx.log.error('scheduler.look', 'outside-waits.ts refresh', error)
      }
    }, 20_000)
    timer.unref()
    return () => clearInterval(timer)
  })
}
