import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Task } from '../../shared/contract'
import { REVIEW_AGAIN_CHANGED, reviewDeliveryLabel } from '../../shared/review'

export const REVIEW_AGAIN_PENDING = 'Check or discard the saved review request before requesting another review.'

interface Scope {
  task: Task
  orgId: string
  ownerNode: string
  ownerCounter: number
}

export function reviewAgainScope(ctx: Context, taskId: string): Scope {
  const task = ctx.projects.task(taskId)
  const project = task && ctx.projects.project(task.projectId)
  if (!task || !project || project.orgId !== ctx.orgs.active()) throw new Error(REVIEW_AGAIN_CHANGED)
  return { task, orgId: project.orgId, ownerNode: task.ownerNode ?? ctx.nodes.self().id, ownerCounter: task.ownerCounter ?? 0 }
}

const key = ({ orgId, task }: Scope) => [orgId, task.projectId, task.id] as const

interface StoredRequest {
  requestId: string
  ownerNode: string
  ownerCounter: number
  revisionHash: string
  openedAt: number
  delivery: string | null
}

export function readPendingReviewAgain(db: DatabaseSync, scope: Scope): StoredRequest | undefined {
  return db.prepare(`
    SELECT request_id AS requestId, owner_node AS ownerNode, owner_counter AS ownerCounter,
      revision_hash AS revisionHash, opened_at AS openedAt, delivery
    FROM pending_review_again WHERE org_id=? AND project_id=? AND task_id=?
  `).get(...key(scope)) as StoredRequest | undefined
}

export function saveReviewAgain(db: DatabaseSync, scope: Scope, revisionHash: string): string {
  const requestId = randomUUID()
  const insert = db.prepare(`
    INSERT INTO pending_review_again (org_id, project_id, task_id, request_id, owner_node, owner_counter, revision_hash, opened_at, delivery)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (org_id, project_id, task_id) DO NOTHING
  `).run(...key(scope), requestId, scope.ownerNode, scope.ownerCounter, revisionHash, Date.now(), reviewDeliveryLabel(scope.task) ?? null)
  if (!insert.changes) throw new Error(REVIEW_AGAIN_PENDING)
  return requestId
}

export function requirePendingReviewAgain(ctx: Context, taskId: string, requestId: string) {
  const scope = reviewAgainScope(ctx, taskId)
  const pending = readPendingReviewAgain(ctx.db.database, scope)
  if (pending?.requestId !== requestId || pending.ownerNode !== scope.ownerNode || pending.ownerCounter !== scope.ownerCounter) {
    throw new Error('This saved review request is no longer available.')
  }
  return { scope, pending }
}

export function forgetReviewAgain(db: DatabaseSync, scope: Scope, requestId: string): void {
  db.prepare('DELETE FROM pending_review_again WHERE org_id=? AND project_id=? AND task_id=? AND request_id=?')
    .run(...key(scope), requestId)
}
