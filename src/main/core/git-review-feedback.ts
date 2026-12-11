import { createHash } from 'node:crypto'
import type { Task, TaskDiffVersion } from '../../shared/contract'
import { diffRowLines } from '../../shared/diff-lines'
import { isDeliveryPath } from '../../shared/folder-delivery'
import type { GitLineAnchor } from '../../shared/review-feedback'
import { reviewDeliveryRevision } from '../../shared/review'
import { gitTaskBase, gitTaskDiff } from './git'
import { reviewedTree } from './reviewer-merge'
import { protectedPath } from './task-files'

export async function gitReviewPatch(task: Task): Promise<TaskDiffVersion | undefined> {
  if (task.status !== 'Review' || task.dispatchState === 'awaiting_merge' || !task.worktree) return undefined
  const base = await gitTaskBase(task.worktree)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) return undefined
  const tree = await reviewedTree(task.worktree)
  if (task.reviewTree !== undefined && tree !== task.reviewTree) return undefined
  const result = await gitTaskDiff(task.worktree, undefined, false, undefined, { base, head: tree })
  const safe = (path: string): boolean => isDeliveryPath(path) && !protectedPath(path)
  // A replaced file can become a directory. Keep only patches for one Git file.
  const files = result.files.filter(file => safe(file.path) && (file.oldPath === undefined || safe(file.oldPath))
    && (file.diff === '' || file.diff.match(/^diff --git /gm)?.length === 1))
  const omitted = result.omitted.filter(safe)
  if (files.length === 0) return undefined
  const id = createHash('sha256').update(JSON.stringify([base, result.head, tree, files, omitted])).digest('hex')
  return {
    name: 'Current review', comparedWith: `Task base ${base.slice(0, 12)}`, tree, files, omitted,
    reviewPatch: { id, revision: reviewDeliveryRevision(task) },
    ...(omitted.length ? { reason: 'The diff reached its size limit. Files left out: ' + omitted.join(', ') } : {}),
  }
}

export async function gitReviewLineMatches(task: Task, anchor: GitLineAnchor): Promise<boolean> {
  // Silent: an unreadable checkout makes the anchor unavailable.
  const version = await gitReviewPatch(task).catch(() => undefined)
  if (version?.reviewPatch?.id !== anchor.patch) return false
  const file = version.files.find(file => file.path === anchor.path)
  return file !== undefined && diffRowLines(file.diff)[anchor.row - 1] !== undefined
}
