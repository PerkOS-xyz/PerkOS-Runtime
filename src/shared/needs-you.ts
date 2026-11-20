import type { CoordinationMessage, NodeView, Project, Task, TaskReview } from './contract'
import { canRepairTask, isWorkRetryNotice, mergeAgainAfter, mergeAgainTries, MERGE_CHECK_TIMEOUT, repairsToday, reviewExit, type ReviewExit, UNTOUCHED_FAILURES } from './review-exits'
import { COMPUTER_OFFLINE_MS } from './computer-watch'
import { wasMerged } from './leftover'
import { groupNotices, settledBy } from './sparky-notes'
import { ownerMergeLine } from './merges'
import { manualMergeLine, waitingForReviewer } from './review'
import { waitingFor } from './tasks'

export interface NeedsYouItem {
  taskId?: string
  questionId?: string
  code?: string
  name: string
  projectId: string
  reason: string
  ownerNode?: string
  since: number
  pr?: string
  action: 'open' | 'open-pull-request'
}

function finished(task: Task): boolean {
  return task.status === 'Done' || task.mergeRequest?.state === 'merged' || wasMerged(task)
}

export function approvedMerge(project: Pick<Project, 'selfRepair'> & Partial<Pick<Project, 'mergeAfterApproval'>>, task: Task): boolean {
  if (task.dispatchState !== 'awaiting_merge') return false
  const merge = task.mergeRequest
  if (merge !== undefined) return merge.state === 'merging' || merge.state === 'retry'
    || (merge.state === 'ready' && project.mergeAfterApproval === true && task.approvalBy === 'person' && task.approvedHead === merge.head)
    || (merge.state === 'blocked' && task.approvalBy === 'person' && task.approvedHead === merge.head
      && (MERGE_CHECK_TIMEOUT.test(merge.reason) || UNTOUCHED_FAILURES.test(merge.reason))
      && mergeAgainAfter(merge.reason, merge.tries ?? 0) !== undefined)
  return task.reviewNotice === 'Person decided.' || (task.approvalBy === 'person' && Boolean(task.pr)
    && task.reviewNotice !== 'Merge stopped by the person.' && !task.reviewNotice?.startsWith('Waiting for you:')
    && manualMergeLine(task, project.selfRepair !== false) === undefined)
}

type AttentionProject = Pick<Project, 'id' | 'selfRepair' | 'merger'> & Partial<Pick<Project, 'review' | 'mergeAfterApproval'>>

export interface AttentionComputers {
  computers: readonly Partial<Pick<NodeView, 'id' | 'name' | 'lastSeenAt' | 'state'>>[]
  here: string
  now: number
}

/** Check an offline report against the same live computer evidence used by Sparky's status. */
export function checkComputerNotice(message: CoordinationMessage, { computers, here, now }: AttentionComputers,
  unconfirmed: (text: string) => CoordinationMessage = () => message): CoordinationMessage | undefined {
  // Older notices have only the target name in their text. The sender may be a different computer.
  const name = /^(.+?) (?:has not answered for |has been offline for |is not answering\b)/i.exec(message.text)?.[1]
  if (name === undefined) return message
  const matches = computers.filter(node => node.name === name)
  if (matches.length === 0 && name === here) return undefined
  const node = matches.length === 1 && name !== here ? matches[0] : undefined
  if (node?.state === 'online') return undefined
  const seen = node?.lastSeenAt
  if (seen === undefined || !Number.isFinite(seen)) return unconfirmed(`I could not check whether ${name} is answering.`)
  if (seen > message.ts || now - seen < COMPUTER_OFFLINE_MS) return undefined
  return message
}

/** The notices that still ask for something on this board. */
export function openPersonNotices(project: AttentionProject, tasks: readonly Task[], messages: readonly CoordinationMessage[], computers?: AttentionComputers): CoordinationMessage[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  return messages.filter(message => {
    if (message.to !== 'person' || message.ok === true) return false
    if (message.taskId === undefined) return computers === undefined || checkComputerNotice(message, computers) !== undefined
    const task = byId.get(message.taskId)
    if (task === undefined || finished(task) || approvedMerge(project, task)) return false
    if (settledBy(message, id => byId.get(id)) !== undefined) return false
    if (message.action?.kind === 'accept-rule' || message.action?.kind === 'drop-wait') return true
    return (task.statusAt ?? 0) <= message.ts && (task.updatedAt <= message.ts
      || !(task.status === 'In progress' || task.dispatchState === 'working' || task.dispatchState === 'queued'
        || (message.review === true && !task.reviewNotice)))
  })
}

export function repairsReview(project: AttentionProject, task: Task, exit: ReviewExit, today?: number): boolean {
  if (isWorkRetryNotice(task.reviewNotice) || mergeAgainTries(task) !== undefined) return true
  if (project.review !== 'reviewer' && exit.reason !== 'a test may add a secret') return false
  const canSendBack = exit.kind === 'send back' && task.agentId !== undefined
  return (canSendBack || exit.kind === 'retry' || exit.kind === 'another reviewer' || exit.kind === 'local reviewer')
    && canRepairTask(project.selfRepair !== false, task.repair, today)
}

function taskReason(project: AttentionProject, task: Task, waiting: boolean, publicReasons: boolean, today: number, computers?: AttentionComputers): string | undefined {
  if (finished(task) || approvedMerge(project, task)) return undefined
  if (task.conflicts?.length) return 'Changed on two computers'
  if (task.dispatchState === 'failed' || (task.dispatchState === 'held' && task.error)) return !publicReasons && task.error ? 'Stopped trying: ' + task.error : 'Dispatch failed'
  const review = task.reviews?.find(record => record.id === task.reviewAttempt && (record.state === 'queued' || record.state === 'reviewing'))
  const nodeId = review?.nodeId ?? (task.dispatchState === 'awaiting_merge' ? project.merger?.nodeId : undefined) ?? task.ownerNode
  const offline = nodeId === undefined ? undefined : computers?.computers.find(node => node.id === nodeId && node.state === 'offline')
  if (offline && (review || task.dispatchState === 'awaiting_merge' || task.status === 'In progress'
    || task.dispatchState === 'queued' || task.dispatchState === 'working')) return publicReasons ? 'Computer offline' : `Waiting for ${offline.name} to come online`
  // A delegated merge can still stop on the owner's computer.
  const ownerMerge = ownerMergeLine(project, task)
  if (ownerMerge !== undefined) return ownerMerge === task.reviewNotice
    ? (publicReasons ? 'Merge blocked' : ownerMerge) : undefined
  const merge = task.mergeRequest
  if (merge?.state === 'ready') return 'Ready to merge'
  if (merge?.state === 'blocked') return (!publicReasons && merge.reason) || 'Merge blocked'
  if (merge?.state === 'dismissed') return (!publicReasons && merge.reason) || 'Merge dismissed'
  if (task.status !== 'Review' || waiting || task.dispatchState === 'working' || task.dispatchState === 'queued' || merge?.state === 'merging' || merge?.state === 'merged' || merge?.state === 'retry') return undefined
  if (task.reviewAttempt !== undefined) {
    const state = task.reviews?.find(review => review.id === task.reviewAttempt)?.state
    if (state === undefined || state === 'queued' || state === 'reviewing') return undefined
  }
  const notice = task.reviewNotice
  if (waitingForReviewer(notice) || isWorkRetryNotice(notice)) return undefined
  const exit = reviewExit(notice)
  if (notice && (exit.kind === 'none' || repairsReview(project, task, exit, today))) return undefined
  if (task.dispatchState !== undefined && (!notice || /^Person decided/.test(notice))) return undefined
  if (exit.reason === 'diff too large for every reviewer') return 'Diff too large for every reviewer'
  if (publicReasons) return notice && exit.reason !== 'unknown' ? exit.reason[0]!.toUpperCase() + exit.reason.slice(1) : 'Ready for your review'
  return notice?.replace(/^Waiting for you:\s*/i, '').replace(/\s*The person needs to review( this task)?\.?$/i, '').replace(/\.$/, '') || 'Ready for your review'
}

/** One item per task or standalone question, oldest first. */
export function needsYou(project: AttentionProject, tasks: readonly Task[], messages: readonly CoordinationMessage[] = [], options: {
  owner?: string | undefined
  waitingIds?: ReadonlySet<string>
  activeIds?: ReadonlySet<string>
  computers?: AttentionComputers
  /** Use fixed reasons for reports that must omit free-form text. */
  publicReasons?: boolean
  /** A surface with fixed reasons can still offer the pull request action. */
  includePullRequests?: boolean
  repairsToday?: number | undefined
} = {}): NeedsYouItem[] {
  const { owner, activeIds, publicReasons = false } = options
  const today = options.repairsToday ?? repairsToday(tasks, Date.now())
  const waiting = options.waitingIds ?? new Set([...waitingFor(tasks)].filter(([, blockers]) => blockers.length > 0).map(([id]) => id))
  const questions = new Map<string, CoordinationMessage>()
  const items: NeedsYouItem[] = []
  const standalone: CoordinationMessage[] = []
  for (const message of openPersonNotices(project, tasks, messages, options.computers)) {
    if (message.taskId === undefined) {
      if (owner === undefined || message.from === owner) standalone.push(message)
    } else {
      const previous = questions.get(message.taskId)
      if (previous === undefined || previous.ts < message.ts) questions.set(message.taskId, message)
    }
  }
  for (const { message, all } of groupNotices(standalone)) {
    items.push({ questionId: message.id, projectId: project.id, name: 'Coordinator question', reason: publicReasons ? 'Open question' : message.text, ownerNode: message.from, since: all.at(-1)!.ts, action: 'open' })
  }
  for (const task of tasks) {
    const question = questions.get(task.id)
    const boardReason = taskReason(project, task, waiting.has(task.id) || activeIds?.has(task.id) === true, publicReasons, today, options.computers)
    // An already listed task belongs to its owner. A question that adds an item belongs to its sender.
    const taskOwner = boardReason === undefined ? question?.from : task.ownerNode ?? task.createdOn
    if (owner !== undefined && taskOwner !== undefined && taskOwner !== owner) continue
    const reason = boardReason ?? (publicReasons && question !== undefined ? 'Open question' : question?.text)
    if (reason === undefined) continue
    const latestReview = task.reviews?.reduce<TaskReview | undefined>((latest, review) => latest === undefined || review.round >= latest.round ? review : latest, undefined)
    const since = Math.max(task.statusAt ?? -Infinity, latestReview?.finishedAt ?? -Infinity, question?.ts ?? -Infinity)
    const pr = task.pr ?? task.mergeRequest?.pr
    const manual = Boolean(pr) && boardReason !== undefined && manualMergeLine(task, project.selfRepair !== false, today) !== undefined
    items.push({
      taskId: task.id, name: task.name, projectId: project.id,
      ...(task.code === undefined ? {} : { code: task.code }),
      ...(taskOwner === undefined ? {} : { ownerNode: taskOwner }),
      ...(question === undefined ? {} : { questionId: question.id }),
      reason: reason.replace(/\s+/g, ' ').trim().slice(0, 160),
      since: Number.isFinite(since) ? since : task.updatedAt,
      action: manual ? 'open-pull-request' : 'open',
      ...(manual && pr && (!publicReasons || options.includePullRequests) ? { pr } : {}),
    })
  }
  return items.sort((a, b) => a.since - b.since)
}
