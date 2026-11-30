import type { CoordinationMessage, Project, Task, TaskReview } from './contract'
import { baseCheckDue, canRepairTask, CHECKS_WITHOUT_CHANGE, FILE_SCOPE_NOTICE, isMergeBaseMoved, isMergeTurnWaiting, isWorkRetryNotice, mergeAgainAfter, mergeAgainTries, MERGE_CARD_CONFLICT, MERGE_CHECK_TIMEOUT, MERGE_TURN_STOP, personApprovalLine, PERSON_SENT_BACK, PERSON_STOPPED, repairsToday, reviewExit, UNTOUCHED_FAILURES } from './review-exits'
import { isBuilderWait } from './activity'
import { wasMerged } from './leftover'
import { ownerMergeLine } from './merges'
import { FOLDER_WAIT_SUFFIX } from './projects-across-nodes'
import { manualMergeLine, waitingForReviewer } from './review'
import { PLAIN_FOLDER_ELSEWHERE } from './routing'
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

function taskDependents(tasks: readonly Task[]): Map<string, string[]> {
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    if (task.status === 'Done' || wasMerged(task)) continue
    for (const id of task.parents ?? []) {
      const children = dependents.get(id) ?? []
      children.push(task.id)
      dependents.set(id, children)
    }
  }
  return dependents
}

function dependentTasks(dependents: ReadonlyMap<string, string[]>, taskId: string): Set<string> {
  const seen = new Set([taskId])
  for (const id of seen) {
    for (const child of dependents.get(id) ?? []) seen.add(child)
  }
  seen.delete(taskId)
  return seen
}

/** Unfinished descendants of each stopped task, with a shared descendant counted once. */
export function stoppedTaskWaiters(tasks: readonly Task[]): Map<string, Set<string>> {
  const dependents = taskDependents(tasks)
  const stopped = new Map<string, Set<string>>()
  for (const task of tasks) {
    if (!isStoppedTask(task) || (task.dispatchState === 'held' && splitParts(task, tasks).length > 0)) continue
    stopped.set(task.id, dependentTasks(dependents, task.id))
  }
  return stopped
}

export function canOfferDropWait(task: Task, parent: Task, blockerId: string, waiters: ReadonlySet<string> | undefined): boolean {
  return task.status === 'Backlog' && task.parents?.includes(parent.id) === true && waiters?.has(task.id) === true
    && (parent.id === blockerId || waiters.has(parent.id)) && fileWaits(task.files ?? [], [parent]).length === 0
}

export function waitsForBuilder(task: Task): boolean {
  return task.dispatchState === 'queued' || task.dispatchState === 'command_retry' || task.dispatchState === 'after_update'
    || (task.status === 'Backlog' && task.dispatchState === undefined
      && (isBuilderWait(task.waitNotice) || task.waitNotice?.startsWith('Waits: every builder slot is taken') === true))
}

export function mergeRetry(task: Task): { retryAt?: number } | undefined {
  const card = task.mergeRequest
  if (card?.state === 'retry') return {}
  const notice = card?.state === 'blocked' ? card.reason : task.reviewNotice
  if (notice?.startsWith(CHECKS_WITHOUT_CHANGE)) {
    const checks = card?.checksWithout ?? task.checksWithout
    return checks === undefined ? {} : { retryAt: baseCheckDue(checks.since ?? checks.at, checks.at) }
  }
  if (!UNTOUCHED_FAILURES.test(notice ?? '') && !MERGE_CHECK_TIMEOUT.test(notice ?? '')) return undefined
  if (task.dispatchState !== 'awaiting_merge') return undefined
  const cardRetry = card?.state === 'blocked'
  if (cardRetry ? task.approvalBy !== 'person' || task.approvedHead !== card.head : task.approvalBy !== 'reviewer') return undefined
  const wait = mergeAgainAfter(notice, (cardRetry ? card.tries : task.mergeAgain?.tries) ?? 0)
  if (wait === undefined) return undefined
  const at = cardRetry ? card.blockedAt : task.reviewNoticeAt === undefined ? undefined
    : Math.max(task.reviewNoticeAt, task.mergeAgain?.at ?? 0)
  return at === undefined ? {} : { retryAt: at + wait }
}

type DecisionProject = Pick<Project, 'id' | 'selfRepair' | 'merger' | 'mergeAfterApproval'>

function taskReason(project: DecisionProject, task: Task, board: readonly Task[], { publicReasons, includeHeld }: NeedsYouOptions, today: number): string | undefined {
  const notice = task.reviewNotice
  if (isMergeTurnWaiting(notice) || task.mergeRequest?.state === 'merging' || mergeRetry(task) !== undefined) return undefined
  if (task.conflicts?.length) return 'Changed on two computers'
  if (task.dispatchState === 'failed') return !publicReasons && task.error ? 'Stopped trying: ' + task.error : 'Dispatch failed'
  if (notice === PERSON_STOPPED || notice === PERSON_SENT_BACK || notice === 'Merge stopped by the person.') return notice.slice(0, -1)
  if (task.waitNotice === PLAIN_FOLDER_ELSEWHERE || task.waitNotice?.endsWith(FOLDER_WAIT_SUFFIX)) {
    return publicReasons ? 'Project folder needs setup' : task.waitNotice
  }
  if (task.dispatchState === 'held') {
    if (splitParts(task, board).length > 0) return undefined
    if (task.error?.startsWith(FILE_SCOPE_NOTICE)) return publicReasons ? 'File scope needs a decision' : task.error
    if (includeHeld) return !publicReasons && task.error ? 'Held: ' + task.error : 'Task held'
  }
  if (task.dispatchState === 'awaiting_merge' && task.approvalBy === 'reviewer' && notice?.startsWith(MERGE_TURN_STOP)) {
    return publicReasons ? 'Merge checks take longer than the project allows' : notice
  }
  // The owner's computer merges it: a stale merge card there waits for no one.
  if (ownerMergeLine(project, task) !== undefined) return undefined
  const merge = task.mergeRequest
  if (merge?.state === 'ready') return project.mergeAfterApproval && task.approvalBy === 'person' && task.approvedHead === merge.head ? undefined : 'Ready to merge'
  if (merge?.state === 'blocked') {
    const conflictRepair = merge.reason === MERGE_CARD_CONFLICT && task.dispatchState === 'awaiting_merge'
      && task.approvalBy === 'person' && project.selfRepair !== false && task.approvedHead === merge.head && task.pr === merge.pr
      && task.agentId !== undefined && task.worktree !== undefined && task.pushRepo !== undefined && task.branch !== undefined
    if (isMergeBaseMoved(merge.reason) || conflictRepair) return undefined
    return (!publicReasons && merge.reason) || 'Merge blocked'
  }
  if (merge?.state === 'dismissed') return (!publicReasons && merge.reason) || 'Merge dismissed'
  if (task.status !== 'Review' || merge?.state === 'merged' || merge?.state === 'retry') return undefined
  if (personApprovalLine(task) !== undefined) return undefined
  if (waitingForReviewer(notice) || isWorkRetryNotice(notice) || (task.reviewedBy !== undefined && mergeAgainTries(task) !== undefined)) return undefined
  const exit = reviewExit(notice)
  if (notice && (exit.kind === 'none' || (exit.kind !== 'person' && canRepairTask(project.selfRepair !== false, task.repair, today)))) return undefined
  if (task.dispatchState !== undefined && (!notice || /^Person decided/.test(notice))) return undefined
  if (exit.reason === 'diff too large for every reviewer') return 'Diff too large for every reviewer'
  if (publicReasons) return notice && exit.reason !== 'unknown' ? exit.reason[0]!.toUpperCase() + exit.reason.slice(1) : 'Ready for your review'
  return notice?.replace(/^Waiting for you:\s*/i, '').replace(/\s*The person needs to review( this task)?\.?$/i, '').replace(/\.$/, '') || 'Ready for your review'
}

/** One item per task or standalone question, with blockers first and age breaking ties. */
export function needsYou(project: DecisionProject, tasks: readonly Task[], messages: readonly CoordinationMessage[] = [], options: NeedsYouOptions = {}): NeedsYouItem[] {
  const { owner, activeIds, publicReasons = false } = options
  const today = options.repairsToday ?? repairsToday(tasks, Date.now())
  const byId = new Map(tasks.map(task => [task.id, task]))
  const waiting = options.waitingIds ?? new Set([...waitingFor(tasks)].filter(([, blockers]) => blockers.length > 0).map(([id]) => id))
  const dependents = taskDependents(tasks)
  const questions = new Map<string, CoordinationMessage>()
  const items: NeedsYouItem[] = []
  for (const message of messages) {
    if (message.to !== 'person' || message.ok === true || message.action?.kind === 'accept-rule') continue
    const task = message.taskId === undefined ? undefined : byId.get(message.taskId)
    if (task?.status === 'Done' || (task !== undefined && (wasMerged(task) || personApprovalLine(task) !== undefined))) continue
    if (task !== undefined) {
      const previous = questions.get(task.id)
      if (previous === undefined || previous.ts < message.ts) questions.set(task.id, message)
    } else if (owner === undefined || message.from === owner) {
      items.push({ questionId: message.id, projectId: project.id, name: 'Coordinator question', reason: publicReasons ? 'Open question' : message.text, ownerNode: message.from, since: message.ts, action: 'open' })
    }
  }
  for (const task of tasks) {
    if (task.status === 'Done' || wasMerged(task) || task.mergeRequest?.state === 'merged' || waiting.has(task.id)
      || waitsForBuilder(task) || task.dispatchState === 'working' || activeIds?.has(task.id)
      || task.reviewNotice?.startsWith('Sparky is rethinking')) continue
    if (task.status === 'Review' && task.reviewAttempt !== undefined) {
      const state = task.reviews?.find(review => review.id === task.reviewAttempt)?.state
      if (state === undefined || state === 'queued' || state === 'reviewing' || activeIds?.has(task.reviewAttempt)) continue
    }
    const mergeWait = task.dispatchState === 'awaiting_merge' || task.mergeRequest !== undefined
    const waitingTasks = dependents.has(task.id) ? dependentTasks(dependents, task.id).size : 0
    const largeBlocker = !mergeWait && (options.includeHeld || options.includeLargeBlockers) && isStoppedTask(task)
      && (task.dispatchState !== 'held' || splitParts(task, tasks).length === 0)
      && waitingTasks >= MANY_WAITING_TASKS
    const boardReason = taskReason(project, task, tasks, largeBlocker ? { ...options, includeHeld: true } : options, today)
      ?? (largeBlocker ? 'Task stopped' : undefined)
    const question = mergeWait && boardReason === undefined ? undefined : questions.get(task.id)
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
