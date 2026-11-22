import type { Context } from '@deepseek-ai/cordis'
import type { Routine } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { nextRun } from '../../shared/routines'

const MINUTE_MS = 60_000
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

export function watchRoutines(ctx: Context, clock = Date.now): void {
  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = clock()
      const ownerNode = ctx.nodes.self().id
      for (const { id } of ctx.projects.list()) {
        for (const routine of ctx.projects.routines(id)) {
          if (!routine.enabled || routine.ownerNode !== ownerNode || nextRun(routine, now) > now) continue
          try {
            fire(ctx, routine, now)
          } catch (error) {
            ctx.log.error('scheduler.look', 'routines.ts fire', error)
          }
        }
      }
    }, MINUTE_MS)
    timer.unref()
    return () => clearInterval(timer)
  })
}

function fire(ctx: Context, routine: Routine, now: number): void {
  const { projectId, id, agentId, ownerNode, lastTaskId, name, prompt, acceptance } = routine
  if (ctx.bots.get(agentId) === undefined) {
    ctx.db.transaction(() => {
      ctx.projectChat.note(projectId, `${name} was turned off: its agent no longer exists.`, `routine-disabled-${id}`, now)
      ctx.projects.saveRoutine({ ...routine, enabled: false })
    })
    return
  }
  const previous = lastTaskId === undefined ? undefined : ctx.projects.task(lastTaskId, projectId)
  if (previous !== undefined && previous.status !== 'Done') {
    ctx.log.write('info', 'routine.skipped', {
      projectId, agentId, taskId: previous.id, taskCode: previous.code,
      data: { routineId: id, reason: 'Previous task is still open.' },
    })
    return
  }

  const suffix = ` (${dateTime.format(now)})`
  const task = ctx.db.transaction(() => {
    const created = ctx.projects.createTask({
      projectId, agentId, ownerNode, pin: true, name: name.slice(0, 120 - suffix.length) + suffix,
      prompt, ...(acceptance === undefined ? {} : { acceptance }),
    }, { kind: 'computer', nodeId: ownerNode, ...BY_ITSELF })
    ctx.projects.saveRoutine({ ...routine, lastRunAt: now, lastTaskId: created.id })
    return created
  })
  ctx.log.write('info', 'routine.fired', { projectId, agentId, taskId: task.id, taskCode: task.code, data: { routineId: id } })
}
