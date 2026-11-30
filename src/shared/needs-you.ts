import type { CoordinationMessage, Project, Task, TaskReview } from './contract'
import { canRepairTask, isMergeBaseMoved, MERGE_TURN_STOP, isWorkRetryNotice, personApprovalLine, repairsToday, reviewExit } from './review-exits'
import { ownerMergeLine } from './merges'
import { manualMergeLine, waitingForReviewer } from './review'
import { splitParts, waitingFor } from './tasks'
import { fileWaits } from './file-waits'

export interface NeedsYouItem {
  mergeStall?: true
  taskId?: string
  questionId?: string
  code?: string
  name: string
  projectId: string
  reason: string
  waitingTasks?: number
  ownerNode?: string
  since: number
  pr?: string
  action: 'open' | 'open-pull-request'
}

interface NeedsYouOptions {
  owner?: string | undefined
  waitingIds?: ReadonlySet<string>
  activeIds?: ReadonlySet<string>
  /** Include holds in alerts, since a hold can clear without a person's decision. */
  includeHeld?: boolean
  /** Include a stop holding several tasks even while it may still clear on its own. */
  includeLargeBlockers?: boolean
  /** Use fixed reasons for reports that must omit free-form text. */
  publicReasons?: boolean
  /** A surface with fixed reasons can still offer the pull request action. */
  includePullRequests?: boolean
  repairsToday?: number | undefined
}

export function isStoppedTask(task: Partial<Pick<Task, 'status' | 'dispatchState' | 'reviewNotice'>>): boolean {
  return task.status !== undefined && task.status !== 'Done' && (task.dispatchState === 'failed' || task.dispatchState === 'held'
    || (task.status === 'Review' && task.dispatchState !== 'working' && task.dispatchState !== 'queued'
      && personApprovalLine(task) === undefined && !isWorkRetryNotice(task.reviewNotice)
      && (task.reviewNotice === 'Sparky asked you about it.' || reviewExit(task.reviewNotice).kind !== 'none')))
}

export function waitingTasksLine(count: number): string {
  return count === 1 ? '1 task waits behind it' : `${count} tasks wait behind it`
}

export const MANY_WAITING_TASKS = 4

/** Unfinished descendants of each stopped task, with a shared descendant counted once. */
export function stoppedTaskWaiters(tasks: readonly Task[]): Map<string, Set<string>> {
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    if (task.status === 'Done') continue
    for (const id of task.parents ?? []) {
      const children = dependents.get(id) ?? []
      children.push(task.id)
      dependents.set(id, children)
    }
  }
  const stopped = new Map<string, Set<string>>()
  for (const task of tasks) {
    if (!isStoppedTask(task) || (task.dispatchState === 'held' && splitParts(task, tasks).length > 0)) continue
    const seen = new Set([task.id])
    for (const id of seen) {
      for (const child of dependents.get(id) ?? []) seen.add(child)
    }
    seen.delete(task.id)
    stopped.set(task.id, seen)
  }
  return stopped
}

export function canOfferDropWait(task: Task, parent: Task, blockerId: string, waiters: ReadonlySet<string> | undefined): boolean {
  return task.status === 'Backlog' && task.parents?.includes(parent.id) === true && waiters?.has(task.id) === true
    && (parent.id === blockerId || waiters.has(parent.id)) && fileWaits(task.files ?? [], [parent]).length === 0
}

function taskReason(project: Pick<Project, 'selfRepair' | 'merger' | 'mergeAfterApproval'>, task: Task, board: readonly Task[], waiting: boolean, { publicReasons, includeHeld }: NeedsYouOptions, today: number): string | undefined {
  if (task.conflicts?.length) return 'Changed on two computers'
  if (task.status === 'Done') return undefined
  if (task.dispatchState === 'failed') return !publicReasons && task.error ? 'Stopped trying: ' + task.error : 'Dispatch failed'
  if (task.dispatchState === 'held' && includeHeld) {
    if (splitParts(task, board).length > 0) return undefined
    return !publicReasons && task.error ? 'Held: ' + task.error : 'Task held'
  }
  if (task.dispatchState === 'awaiting_merge' && task.approvalBy === 'reviewer' && task.reviewNotice?.startsWith(MERGE_TURN_STOP)) {
    return publicReasons ? 'Merge checks take longer than the project allows' : task.reviewNotice
  }
  // The owner's computer merges it: a stale merge card there waits for no one.
  if (ownerMergeLine(project, task) !== undefined) return undefined
  const merge = task.mergeRequest
  if (merge?.state === 'ready') return project.mergeAfterApproval && task.approvalBy === 'person' && task.approvedHead === merge.head ? undefined : 'Ready to merge'
  if (merge?.state === 'blocked') return isMergeBaseMoved(merge.reason) ? undefined : (!publicReasons && merge.reason) || 'Merge blocked'
  if (merge?.state === 'dismissed') return (!publicReasons && merge.reason) || 'Merge dismissed'
  if (task.status !== 'Review' || waiting || task.dispatchState === 'working' || task.dispatchState === 'queued' || merge?.state === 'merging' || merge?.state === 'merged' || merge?.state === 'retry') return undefined
  if (task.reviewAttempt !== undefined) {
    const state = task.reviews?.find(review => review.id === task.reviewAttempt)?.state
    if (state === undefined || state === 'queued' || state === 'reviewing') return undefined
  }
  if (personApprovalLine(task) !== undefined) return undefined
  const notice = task.reviewNotice
  if (waitingForReviewer(notice) || isWorkRetryNotice(notice)) return undefined
  const exit = reviewExit(notice)
  if (notice && (exit.kind === 'none' || (exit.kind !== 'person' && canRepairTask(project.selfRepair !== false, task.repair, today)))) return undefined
  if (task.dispatchState !== undefined && (!notice || /^Person decided/.test(notice))) return undefined
  if (exit.reason === 'diff too large for every reviewer') return 'Diff too large for every reviewer'
  if (publicReasons) return notice && exit.reason !== 'unknown' ? exit.reason[0]!.toUpperCase() + exit.reason.slice(1) : 'Ready for your review'
  return notice?.replace(/^Waiting for you:\s*/i, '').replace(/\s*The person needs to review( this task)?\.?$/i, '').replace(/\.$/, '') || 'Ready for your review'
}

/** One item per task or standalone question, with blockers first and age breaking ties. */
export function needsYou(project: Pick<Project, 'id' | 'selfRepair' | 'merger' | 'mergeAfterApproval'>, tasks: readonly Task[], messages: readonly CoordinationMessage[] = [], options: NeedsYouOptions = {}): NeedsYouItem[] {
  const { owner, activeIds, publicReasons = false } = options
  const today = options.repairsToday ?? repairsToday(tasks, Date.now())
  const byId = new Map(tasks.map(task => [task.id, task]))
  const waiting = options.waitingIds ?? new Set([...waitingFor(tasks)].filter(([, blockers]) => blockers.length > 0).map(([id]) => id))
  const stopped = stoppedTaskWaiters(tasks)
  const questions = new Map<string, CoordinationMessage>()
  const items: NeedsYouItem[] = []
  for (const message of messages) {
    if (message.to !== 'person' || message.ok === true || message.action?.kind === 'accept-rule') continue
    const task = message.taskId === undefined ? undefined : byId.get(message.taskId)
    if (task?.status === 'Done' || (task !== undefined && personApprovalLine(task) !== undefined)) continue
    if (task !== undefined) {
      const previous = questions.get(task.id)
      if (previous === undefined || previous.ts < message.ts) questions.set(task.id, message)
    } else if (owner === undefined || message.from === owner) {
      items.push({ questionId: message.id, projectId: project.id, name: 'Coordinator question', reason: publicReasons ? 'Open question' : message.text, ownerNode: message.from, since: message.ts, action: 'open' })
    }
  }
  for (const task of tasks) {
    const question = questions.get(task.id)
    const waitingTasks = stopped.get(task.id)?.size ?? 0
    const largeBlocker = (options.includeHeld || options.includeLargeBlockers) && waitingTasks >= MANY_WAITING_TASKS
    const boardReason = taskReason(project, task, tasks, waiting.has(task.id) || activeIds?.has(task.id) === true,
      largeBlocker ? { ...options, includeHeld: true } : options, today) ?? (largeBlocker ? 'Task stopped' : undefined)
    // An already listed task belongs to its owner. A question that adds an item belongs to its sender.
    const taskOwner = boardReason === undefined ? question?.from : task.ownerNode ?? task.createdOn
    if (owner !== undefined && taskOwner !== undefined && taskOwner !== owner) continue
    const reason = boardReason ?? (publicReasons && question !== undefined ? 'Open question' : question?.text)
    if (reason === undefined) continue
    const latestReview = task.reviews?.reduce<TaskReview | undefined>((latest, review) => latest === undefined || review.round >= latest.round ? review : latest, undefined)
    const since = Math.max(task.statusAt ?? -Infinity, latestReview?.finishedAt ?? -Infinity, question?.ts ?? -Infinity)
    const pr = task.pr ?? task.mergeRequest?.pr
    const manual = Boolean(pr) && boardReason !== undefined && manualMergeLine(task, project.selfRepair !== false, today) !== undefined
    const suffix = waitingTasks > 0 ? ` · ${waitingTasksLine(waitingTasks)}` : ''
    items.push({
      taskId: task.id, name: task.name, projectId: project.id,
      ...(task.code === undefined ? {} : { code: task.code }),
      ...(taskOwner === undefined ? {} : { ownerNode: taskOwner }),
      ...(question === undefined ? {} : { questionId: question.id }),
      reason: reason.replace(/\s+/g, ' ').trim().slice(0, 160 - suffix.length) + suffix,
      ...(waitingTasks > 0 ? { waitingTasks } : {}),
      since: Number.isFinite(since) ? since : task.updatedAt,
      action: manual ? 'open-pull-request' : 'open',
      ...(manual && pr && (!publicReasons || options.includePullRequests) ? { pr } : {}),
    })
  }
  return items.sort((a, b) => (b.waitingTasks ?? 0) - (a.waitingTasks ?? 0) || a.since - b.since)
}
