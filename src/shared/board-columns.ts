import type { Task, TaskStatus } from './contract'

export type BoardColumn =
  | { id: string; label: string; kind: 'plan' | 'build' | 'review'; seat: string }
  | { id: string; label: string; kind: 'approve' | 'done' }

type Placement =
  | { columnId: TaskStatus; kind: 'legacy' }
  | { columnId: string; kind: BoardColumn['kind']; notice?: string }

export function currentReviewApproval(task: Task): boolean {
  const approval = task.reviewApproval
  return task.status === 'Review' && approval !== undefined && approval.tree === task.reviewTree
    && approval.at >= (task.statusAt ?? 0) && approval.at >= (task.editedAt ?? 0)
    && task.reviews?.some(review => review.id === approval.reviewId && review.state === 'approved'
      && review.source === approval.source && review.tree === approval.tree && review.finishedAt === approval.at) === true
}

/** Pass columns only for an activated workflow. */
export function resolveBoardColumn(task: Task, columns?: readonly BoardColumn[]): Placement {
  const build = columns?.find(column => column.kind === 'build')
  const review = columns?.find(column => column.kind === 'review')
  const approve = columns?.find(column => column.kind === 'approve')
  const done = columns?.find(column => column.kind === 'done')
  if (!build || !review || !approve || !done) return { columnId: task.status, kind: 'legacy' }
  const plan = columns?.find(column => column.kind === 'plan')
  if (task.status === 'Done') return { columnId: done.id, kind: done.kind }
  if (task.status === 'Review') {
    if (currentReviewApproval(task)) return { columnId: approve.id, kind: approve.kind }
    return { columnId: review.id, kind: review.kind, notice: 'A current reviewer approval is needed.' }
  }
  const planning = task.planning
  const brief = planning?.state === 'accepted' ? planning.brief : undefined
  const files = task.files ?? []
  const accepted = brief && brief.prompt === task.prompt && brief.acceptance === task.acceptance
    && brief.files.length === files.length && brief.files.every((file, index) => file === files[index])
  if (plan && task.status === 'Backlog' && !accepted) {
    const notice = planning?.state === 'clarification' || planning?.state === 'failed' ? planning.notice
      : planning?.state === 'split' ? 'Confirm the proposed split.'
        : planning?.state === 'running' ? undefined : 'An accepted brief is needed.'
    return { columnId: plan.id, kind: plan.kind, ...(notice === undefined ? {} : { notice }) }
  }
  return { columnId: build.id, kind: build.kind }
}
