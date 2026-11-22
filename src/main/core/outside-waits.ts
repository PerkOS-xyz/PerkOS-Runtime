import type { Context } from '@deepseek-ai/cordis'
import { projectScope, TASK } from './board'

export function watchOutsideWaits(ctx: Context): void {
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        // Reads and writes are synchronous, so timer passes cannot overlap.
        const ownerNode = ctx.nodes.self().id
        const projects = new Set(ctx.projects.list().map(project => project.id))
        for (const projectId of projects) {
          for (const task of ctx.projects.board(projectId)) {
            if (task.ownerNode !== ownerNode || task.status === 'Done' || !task.outsideWaits?.length) continue
            const previous = task.outsideWaits
            let completedLabel: string | undefined
            const outsideWaits = previous.flatMap(wait => {
              const status = projects.has(wait.projectId)
                ? ctx.projects.task(wait.taskId, wait.projectId)?.status
                : 'unknown'
              if (status === undefined) return []
              if (status === wait.status) return [wait]
              if (status === 'Done') completedLabel = wait.label
              return [{ ...wait, status }]
            })
            if (outsideWaits.length === previous.length && outsideWaits.every((wait, index) => wait === previous[index])) continue
            ctx.oplog.write(projectScope(projectId), TASK, task.id, { outsideWaits })
            if (completedLabel !== undefined && outsideWaits.every(wait => wait.status === 'Done')) {
              ctx.log.write('info', 'task.outside_wait_done', { projectId, taskId: task.id, taskCode: task.code, data: { label: completedLabel } })
            }
          }
        }
      } catch (error) {
        ctx.log.error('scheduler.look', 'outside-waits.ts refresh', error)
      }
    }, 20_000)
    timer.unref()
    return () => clearInterval(timer)
  })
}
