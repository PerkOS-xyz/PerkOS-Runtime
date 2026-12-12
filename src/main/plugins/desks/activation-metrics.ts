import type { StatementSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Task } from '../../../shared/contract'
import type { DeskActivationSummary } from '../../../shared/desks'
import { PERSON_APPROVED } from '../../../shared/review-exits'
import { scopeProject, TASK } from '../../core/board'

interface Receipt {
  id: string
  task_id: string
  desk_id: string | null
  activated_at: number | null
}

const acceptanceFields = new Set(['status', 'statusAt', 'reviewClosedAt', 'reviewNotice', 'approvalBy', 'completion', 'attempt', 'result'])

function acceptedAt(task: Task | undefined): number | undefined {
  if (!task || task.status !== 'Done' || !task.attempt || !task.result?.trim()
    || task.completion?.kind === 'closed-without-merge') return undefined
  // Closing Review also records a verified merge of the task's branch or pull request.
  if (task.completion) return task.statusAt
  if (!task.reviewClosed && (task.reviewNotice === PERSON_APPROVED || task.approvalBy === 'person' || task.approvalBy === 'reviewer')) {
    return task.statusAt
  }
}

/** Local cohorts. Creation belongs to the original receipt, even after its task or project is removed. */
export class DeskActivationMetrics {
  private readonly pendingReceipts: StatementSync

  constructor(private readonly ctx: Context) {
    const db = ctx.db.database
    this.pendingReceipts = db.prepare(`
      SELECT id, task_id, desk_id, activated_at FROM desk_first_task_requests
      WHERE project_id = ? AND task_id IS NOT NULL AND repeated_at IS NULL
    `)
    const projects = db.prepare(`
      SELECT DISTINCT project_id FROM desk_first_task_requests
      WHERE project_id IS NOT NULL AND task_id IS NOT NULL AND repeated_at IS NULL
    `).all() as { project_id: string }[]
    for (const { project_id } of projects) this.observe(project_id)
    ctx.on('oplog/changed', (scope, changes) => {
      const projectId = scopeProject(scope)
      if (projectId === undefined) return
      const ids = changes === undefined ? undefined : new Set(changes.flatMap(change =>
        change.entity === TASK && acceptanceFields.has(change.field) ? [change.entityId] : []))
      if (ids?.size === 0) return
      this.observe(projectId, ids)
    })
  }

  summary(orgId: string): DeskActivationSummary[] {
    return this.ctx.db.database.prepare(`
      SELECT desk_id AS deskId, desk_version AS version, COUNT(DISTINCT project_id) AS created,
        COUNT(DISTINCT CASE WHEN activated_at IS NOT NULL THEN project_id END) AS activated,
        COUNT(DISTINCT CASE WHEN repeated_at IS NOT NULL THEN project_id END) AS repeated
      FROM desk_first_task_requests
      WHERE org_id = ? AND desk_id IS NOT NULL AND desk_version IS NOT NULL AND project_id IS NOT NULL AND task_id IS NOT NULL
      GROUP BY desk_id, desk_version ORDER BY desk_id, desk_version
    `).all(orgId) as unknown as DeskActivationSummary[]
  }

  private observe(projectId: string, changed?: ReadonlySet<string>): void {
    try { this.capture(projectId, changed) }
    catch (error) { this.ctx.get('log')?.error('io.step', 'activation-metrics.ts capture desk cohort', error) }
  }

  private capture(projectId: string, changed?: ReadonlySet<string>): void {
    const db = this.ctx.db.database
    const receipts = this.pendingReceipts.all(projectId) as unknown as Receipt[]
    if (receipts.length === 0) return
    const project = this.ctx.projects.project(projectId)
    if (!project?.desk) return
    for (const receipt of receipts) {
      // Before these columns existed, a completed receipt can be attributed while its original project is still present.
      if (receipt.desk_id === null) db.prepare('UPDATE desk_first_task_requests SET org_id = ?, desk_id = ?, desk_version = ? WHERE id = ?')
        .run(project.orgId, project.desk.id, project.desk.version, receipt.id)
      const activatedAt = receipt.activated_at ?? acceptedAt(this.ctx.projects.task(receipt.task_id, projectId))
      if (activatedAt === undefined) continue
      const candidates = changed === undefined || receipt.activated_at === null ? this.ctx.projects.board(projectId)
        : [...changed].flatMap(id => this.ctx.projects.task(id, projectId) ?? [])
      let repeatedAt: number | undefined
      for (const task of candidates) {
        // A retry of the first task, a routine, and work already queued before activation do not count as a return.
        if (task.id === receipt.task_id || task.createdAt < activatedAt || !/^(?:computer:[^/]+\/)?person:/.test(task.createdBy ?? '')) continue
        const accepted = acceptedAt(task)
        if (accepted !== undefined && accepted >= activatedAt) repeatedAt = Math.min(repeatedAt ?? accepted, accepted)
      }
      if (receipt.activated_at === null || repeatedAt !== undefined) db.prepare(`
        UPDATE desk_first_task_requests SET activated_at = COALESCE(activated_at, ?), repeated_at = COALESCE(repeated_at, ?) WHERE id = ?
      `).run(activatedAt, repeatedAt ?? null, receipt.id)
    }
  }
}
