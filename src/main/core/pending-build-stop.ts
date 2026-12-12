import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { BUILD_STOP_RECEIPT_UNAVAILABLE, readBuildStopRevision, type PendingBuildStop } from '../../shared/build-stop'

export function buildStopCard(ctx: Context, taskId: string) {
  const task = ctx.projects.task(taskId)
  const project = task && ctx.projects.project(task.projectId)
  if (!task || !project || project.orgId !== ctx.orgs.active()) throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
  return { task, key: [project.orgId, project.id, task.id] as const }
}

type Card = ReturnType<typeof buildStopCard>
type SavedStop = PendingBuildStop & { revision: string }

export function readPendingBuildStop(ctx: Context, { key }: Card): SavedStop | undefined {
  return ctx.db.database.prepare(`
    SELECT request_id AS requestId, revision, attempt FROM pending_build_stop WHERE org_id=? AND project_id=? AND task_id=?
  `).get(...key) as SavedStop | undefined
}

export function savePendingBuildStop(ctx: Context, { task, key }: Card, revision: string): string {
  const requestId = randomUUID()
  const result = ctx.db.database.prepare(`
    INSERT INTO pending_build_stop (org_id, project_id, task_id, request_id, revision, attempt)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (org_id, project_id, task_id) DO NOTHING
  `).run(...key, requestId, revision, task.attempt!.runNumber)
  if (!result.changes) throw new Error('Check or dismiss the saved stop before stopping another build.')
  return requestId
}

export function checkedPendingBuildStop(ctx: Context, taskId: string, requestId: string): SavedStop {
  const card = buildStopCard(ctx, taskId)
  const saved = readPendingBuildStop(ctx, card)
  const target = readBuildStopRevision(saved?.revision)
  if (!saved || !target || saved.requestId !== requestId || card.task.ownerNode !== target.ownerNode
    || (card.task.ownerCounter ?? 0) !== target.ownerCounter) throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
  return saved
}

export function dismissPendingBuildStop(ctx: Context, { key }: Card, requestId: string): void {
  ctx.db.database.prepare('DELETE FROM pending_build_stop WHERE org_id=? AND project_id=? AND task_id=? AND request_id=?')
    .run(...key, requestId)
}
