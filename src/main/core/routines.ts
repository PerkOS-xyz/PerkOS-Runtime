import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Routine } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { nextRun, readRoutine } from '../../shared/routines'
import { projectScope, ROUTINE, TASK } from './board'
import { field } from './json'

const MINUTE_MS = 60_000
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

export function watchRoutines(ctx: Context, clock = Date.now): void {
  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = clock()
      const ownerNode = ctx.nodes.self().id
      for (const { id } of ctx.projects.list()) {
        for (const routine of ctx.projects.routines(id)) {
          if (!routine.enabled || routine.ownerNode !== ownerNode) continue
          const scheduledAt = nextRun(routine, now)
          if (scheduledAt > now) continue
          try {
            fire(ctx, routine, scheduledAt, now)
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

function fire(ctx: Context, observed: Routine, scheduledAt: number, now: number): void {
  const { projectId, id } = observed
  const scope = projectScope(projectId)
  const routine = readRoutine(projectId, id, ctx.oplog.get(scope, ROUTINE, id) ?? {})
  if (!routine?.enabled || routine.ownerNode !== ctx.nodes.self().id || nextRun(routine, now) !== scheduledAt) return
  const { agentId, ownerNode, lastTaskId, name, prompt, acceptance, files } = routine

  // The slot stays the same when the owner changes or a late poll retries it.
  const taskId = createHash('sha256').update(JSON.stringify(['routine-occurrence', projectId, id, scheduledAt])).digest('hex').slice(0, 32)
  if (ctx.oplog.has(scope, TASK, taskId)) {
    const receipt = ctx.oplog.get(scope, TASK, taskId, 'routineOccurrence')?.routineOccurrence
    const firedAt = field(receipt, 'firedAt')
    if (field(receipt, 'routineId') !== id || field(receipt, 'scheduledAt') !== scheduledAt ||
      typeof firedAt !== 'number' || !Number.isInteger(firedAt) || firedAt < scheduledAt || firedAt > 8.64e15) {
      throw new Error('The scheduled task receipt could not be verified.')
    }
    ctx.oplog.write(scope, ROUTINE, id, { lastRunAt: firedAt, lastTaskId: taskId })
    return
  }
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
  const task = ctx.projects.createTask({
    projectId, agentId, ownerNode, pin: true, name: name.slice(0, 120 - suffix.length) + suffix,
    prompt, ...(acceptance === undefined ? {} : { acceptance }), ...(files === undefined ? {} : { files }),
  }, { kind: 'computer', nodeId: ownerNode, ...BY_ITSELF }, {
    taskId, occurrence: { routineId: id, scheduledAt, firedAt: now },
  })
  ctx.log.write('info', 'routine.fired', { projectId, agentId, taskId: task.id, taskCode: task.code, data: { routineId: id } })
}
