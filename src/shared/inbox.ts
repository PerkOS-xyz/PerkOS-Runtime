import type { CoordinationMessage, Project, ProjectPlan, Task } from './contract'
import { canRetryMergeCard, canRetryOwnerMerge, mergeCardState } from './merges'
import { needsYou, type NeedsYouItem } from './needs-you'
import { manualMergeLine } from './review'
import { personApprovalLine, repairsToday } from './review-exits'
import { settledBy } from './sparky-notes'

type InboxProject = Pick<Project, 'id' | 'name' | 'orgId' | 'sharedBusiness' | 'selfRepair' | 'merger' | 'mergeAfterApproval' | 'review'>

export interface InboxProjectSnapshot {
  project: InboxProject
  sourceNode: string
  tasks: readonly Task[]
  messages?: readonly CoordinationMessage[]
  plan?: ProjectPlan
  activeIds?: ReadonlySet<string>
  waitingIds?: ReadonlySet<string>
}

export type InboxTaskAction =
  | { kind: 'approve'; label: string }
  | { kind: 'send-back'; requiresNote: true }
  | { kind: 'merge' | 'decline-merge' | 'retry-merge' | 'ask-again'; requestId: string }
  | { kind: 'open-pull-request'; pr: string }

interface InboxRowBase {
  id: string
  project: InboxProject
  sourceNode: string
  since: number
  sourceName?: string
}

type TaskRow = InboxRowBase & { kind: 'task'; task: Task; reason: string; actions: InboxTaskAction[]; reminders: CoordinationMessage[] }
type QuestionRow = InboxRowBase & { kind: 'question' | 'rule'; task?: Task; message: CoordinationMessage; reminders: CoordinationMessage[] }
export type InboxRow = TaskRow | QuestionRow | (InboxRowBase & { kind: 'plan'; plan: ProjectPlan })

const compareIds = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

function taskActions(project: InboxProject, task: Task, item: NeedsYouItem, today: number): InboxTaskAction[] {
  const actions: InboxTaskAction[] = []
  const request = task.mergeRequest
  const awaitingMerge = task.dispatchState === 'awaiting_merge'
  const pullRequest = item.pr ?? task.pr ?? request?.pr
  if (pullRequest !== undefined) actions.push({ kind: 'open-pull-request', pr: pullRequest })
  if (task.conflicts?.length || task.dispatchState === 'failed') return actions

  const card = mergeCardState(project, task)
  const mergeDecision = card !== undefined && manualMergeLine(task, project.selfRepair !== false, today) === undefined
  if (request !== undefined && mergeDecision) {
    if (request.state === 'ready') actions.push({ kind: 'merge', requestId: request.id }, { kind: 'decline-merge', requestId: request.id })
    if (request.state === 'dismissed') actions.push({ kind: 'ask-again', requestId: request.id })
  }
  const mergeDialog = awaitingMerge && task.pr !== undefined
  if (mergeDialog && canRetryOwnerMerge(task)) actions.push({ kind: 'retry-merge', requestId: task.id })
  else if (request !== undefined && canRetryMergeCard(request) && (mergeDecision || mergeDialog)) {
    actions.push({ kind: 'retry-merge', requestId: request.id })
  }

  const canReview = task.status === 'Review' && task.result !== undefined && !awaitingMerge && request === undefined
  if (canReview) actions.push({ kind: 'approve', label: task.worktree === undefined ? 'Approve' : 'Approve and open a pull request' })
  if (canReview || mergeDialog) actions.push({ kind: 'send-back', requiresNote: true })
  return actions
}

const reviewText = (text: string): string => text.trim().replace(/\s+/g, ' ').replace(/^Waiting for you:\s*/i, '')
  .replace(/\s*The person needs to review( this task)?\.?$/i, '').replace(/\.$/, '').toLowerCase()

function isReviewReminder(message: CoordinationMessage, row: TaskRow): boolean {
  if (message.review !== true || message.action !== undefined || message.key !== undefined || message.ts < (row.task.statusAt ?? -Infinity)) return false
  const reason = reviewText(row.task.reviewNotice ?? '')
  return reason !== '' && (reviewText(message.text) === reason || (message.detail !== undefined && reviewText(message.detail) === reason))
}

/** Project a current board snapshot. The caller supplies the clock used for the repair budget. */
export function projectInbox({ project, sourceNode, tasks, messages = [], plan, activeIds, waitingIds }: InboxProjectSnapshot, now: number): InboxRow[] {
  const base = { project, sourceNode }
  const id = (kind: string, ...key: (string | undefined)[]): string => JSON.stringify([project.id, kind, ...key])
  const byId = new Map(tasks.map(task => [task.id, task]))
  const today = repairsToday(tasks, now)
  const taskRows = new Map<string, TaskRow>()
  for (const item of needsYou(project, tasks, [], { activeIds, waitingIds, repairsToday: today })) {
    const task = item.taskId === undefined ? undefined : byId.get(item.taskId)
    if (task === undefined || task.status === 'Done' || activeIds?.has(task.id) || task.dispatchState === 'working'
      || task.dispatchState === 'queued' || task.dispatchState === 'after_update' || task.mergeRequest?.state === 'merging'
      || task.mergeRequest?.state === 'retry' || task.mergeRequest?.state === 'merged') continue
    taskRows.set(task.id, {
      ...base, id: id('task', task.id), kind: 'task', task, reason: item.reason, since: item.since,
      sourceNode: item.ownerNode ?? sourceNode, sourceName: task.ownerName,
      actions: taskActions(project, task, item, today), reminders: [],
    })
  }

  const questions = new Map<string, QuestionRow>()
  for (const message of [...messages].sort((a, b) => a.ts - b.ts || compareIds(b.id, a.id))) {
    if (message.to !== 'person' || message.ok === true) continue
    const task = message.taskId === undefined ? undefined : byId.get(message.taskId)
    const optional = message.action?.kind === 'accept-rule'
    if (!optional && task !== undefined && (task.status === 'Done' || personApprovalLine(task) !== undefined
      || settledBy(message, taskId => byId.get(taskId)) !== undefined)) continue

    const taskRow = task === undefined ? undefined : taskRows.get(task.id)
    if (taskRow !== undefined && isReviewReminder(message, taskRow)) {
      taskRow.reminders.push(message)
      continue
    }
    const kind = optional ? 'rule' : 'question'
    const rowId = message.key === undefined
      ? id(kind, 'message', message.id)
      : id(kind, 'key', message.taskId, message.key)
    const previous = questions.get(rowId)
    const reminders = previous?.reminders ?? []
    if (previous !== undefined && previous.message.id !== message.id) reminders.push(previous.message)
    questions.set(rowId, {
      ...base, id: rowId, kind, task, message, reminders, since: previous?.since ?? message.ts,
      sourceNode: message.from, sourceName: message.fromName,
    })
  }

  const rows: InboxRow[] = [...taskRows.values(), ...questions.values()]
  if (plan?.state === 'plan_proposed' && plan.projectId === project.id) {
    rows.push({ ...base, id: id('plan', plan.id), kind: 'plan', plan, since: plan.createdAt, sourceName: plan.byName })
  }
  return rows.sort((a, b) => b.since - a.since || compareIds(a.id, b.id))
}
