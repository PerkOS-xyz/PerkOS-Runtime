import type { MergeGroup, Task } from './contract'
import { mergeAgainAfter } from './review-exits'

export const MERGE_GROUP_MAX = 10
export const MERGE_GROUP_AGE_MS = 24 * 60 * 60_000
export const MERGE_GROUP_SKEW_MS = 5 * 60_000

function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 40 && value.length <= 64 && !/[^0-9a-f]/.test(value)
}

export function readMergeGroup(value: unknown): MergeGroup | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { base, heads, tree, passed, at, nodeId } = value as Record<string, unknown>
  if (!isObjectId(base) || !isObjectId(tree) || typeof passed !== 'boolean'
    || typeof at !== 'number' || !Number.isFinite(at) || typeof nodeId !== 'string' || nodeId.length === 0
    || !Array.isArray(heads) || heads.length < 2 || heads.length > MERGE_GROUP_MAX) return undefined

  const orderedHeads: unknown[] = [...heads]
  if (!orderedHeads.every(isObjectId) || new Set(orderedHeads).size !== orderedHeads.length) return undefined
  return { base, heads: orderedHeads, tree, passed, at, nodeId }
}

function currentGroup(group: MergeGroup | undefined, now: number): group is MergeGroup {
  return group !== undefined && group.at <= now + MERGE_GROUP_SKEW_MS && now - group.at < MERGE_GROUP_AGE_MS
}

export function followersInLine(board: readonly Task[], task: Task, now: number, maximum = MERGE_GROUP_MAX): Task[] {
  const approvedAt = task.mergeApproval?.at ?? task.reviewedAt
  if (!task.approvedHead || approvedAt === undefined) return []

  const failedHeads = new Set<string>()
  for (const { mergeGroup } of board) {
    if (currentGroup(mergeGroup, now) && !mergeGroup.passed) {
      for (const head of mergeGroup.heads) failedHeads.add(head)
    }
  }
  if (failedHeads.has(task.approvedHead)) return []

  const followers: { task: Task; at: number }[] = []
  for (const other of board) {
    if (other.id === task.id || other.status !== 'Review' || other.dispatchState !== 'awaiting_merge') continue
    if (!other.approvedHead || other.pushRepo !== task.pushRepo || failedHeads.has(other.approvedHead)) continue
    const state = other.mergeRequest?.state
    if (state === 'merged' || state === 'blocked' || state === 'dismissed') continue
    if (other.approvalBy === 'reviewer' && mergeAgainAfter(other.reviewNotice, other.mergeAgain?.tries ?? 0) === undefined) continue
    const at = other.mergeApproval?.at ?? other.reviewedAt
    if (at === undefined || at < approvedAt || (at === approvedAt && other.id <= task.id)) continue
    followers.push({ task: other, at })
  }
  return followers
    .sort((a, b) => a.at - b.at || (a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0))
    .slice(0, maximum - 1)
    .map(follower => follower.task)
}

export function passedGroup(board: readonly Task[], head: string, now: number): MergeGroup | undefined {
  let latest: MergeGroup | undefined
  for (const { mergeGroup } of board) {
    if (currentGroup(mergeGroup, now) && mergeGroup.passed && mergeGroup.heads.includes(head)
      && (latest === undefined || mergeGroup.at > latest.at)) latest = mergeGroup
  }
  return latest
}
