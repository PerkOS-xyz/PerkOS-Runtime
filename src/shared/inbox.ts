import type { ApprovalView, ChatMessage, CoordinationMessage, InboxProposal, LiveTurnView, Project, ProjectPlan, Task } from './contract'
import { wasMerged } from './leftover'
import { canRetryMergeCard, canRetryOwnerMerge, mergeCardState } from './merges'
import { needsYou, type NeedsYouItem } from './needs-you'
import { manualMergeLine, sensitiveMergeApproval } from './review'
import { personApprovalLine, repairsToday } from './review-exits'
import { settledBy } from './sparky-notes'
import type { SparkyCard } from './sparky-status'
import { waitersOf } from './tasks'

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
  | { kind: 'merge' | 'decline-merge' | 'retry-merge' | 'ask-again'; requestId: string; label?: string }
  | { kind: 'open-pull-request'; pr: string }

export interface InboxConversationSnapshot {
  sourceNode: string
  sourceName?: string
  chatId: string
  project?: InboxProject
  turn?: LiveTurnView
  /** Sparky history with proposal availability resolved by the source. */
  history?: readonly ChatMessage[]
}

interface InboxRowBase {
  id: string
  sourceNode: string
  since: number
  sourceName?: string
  waitingTasks?: number
}

type ProjectRowBase = InboxRowBase & { project: InboxProject }
type TaskRow = ProjectRowBase & {
  kind: 'task'
  task: Task
  reason: string
  actions: InboxTaskAction[]
  reminders: CoordinationMessage[]
  manualMergePr?: string
}
type QuestionRow = ProjectRowBase & { kind: 'question'; task?: Task; message: CoordinationMessage; reminders: CoordinationMessage[] }
type ProjectRow = TaskRow | QuestionRow | (ProjectRowBase & { kind: 'plan'; plan: ProjectPlan })
type ConversationRowBase = InboxRowBase & { chatId: string; project?: InboxProject }
type ApprovalRow = ConversationRowBase & { kind: 'approval'; turnId: string; botId: string; approval: ApprovalView }
type ProposalRow = ConversationRowBase & { kind: 'proposal'; proposalId: string; proposal?: Extract<SparkyCard, { kind: 'proposal' }>; label?: InboxProposal['label'] }
export type InboxRow = ProjectRow | ApprovalRow | ProposalRow

const compareIds = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

export function compareInboxRows(a: InboxRow, b: InboxRow): number {
  return b.since - a.since || compareIds(a.id, b.id)
}

export function isInboxApproval(row: InboxRow): boolean {
  if (row.kind === 'question') {
    const choice = row.message.action?.kind
    return choice === 'add-builder-files' || choice === 'drop-wait' || choice === 'keep-latest' || choice === 'add-reviewer'
  }
  return row.kind !== 'task' || row.manualMergePr !== undefined
    || row.actions.some(action => action.kind === 'approve' || action.kind === 'merge')
}

const highPriority = (row: InboxRow): number => (row.kind === 'task' || row.kind === 'question')
  && row.task?.priority === 'High' ? 1 : 0

export function compareInboxApprovals(a: InboxRow, b: InboxRow): number {
  return (b.waitingTasks ?? 0) - (a.waitingTasks ?? 0) || highPriority(b) - highPriority(a)
    || a.since - b.since || compareIds(a.id, b.id)
}

/** Confirmed pending approvals in the order that clears the most work first. */
export function inboxApprovals(rows: readonly InboxRow[], pullStates: ReadonlyMap<string, string>): InboxRow[] {
  const seenPullRequests = new Set<string>()
  return rows.filter(isInboxApproval).sort(compareInboxApprovals).filter(row => {
    const pr = row.kind === 'task' ? row.manualMergePr : undefined
    if (pr === undefined) return true
    if (seenPullRequests.has(pr) || pullStates.get(pr) !== 'OPEN') return false
    seenPullRequests.add(pr)
    return true
  })
}

export function inboxApprovalCount(rows: readonly InboxRow[], pullStates: ReadonlyMap<string, string>): number {
  return inboxApprovals(rows, pullStates).length
}

export function projectConversationInbox(conversations: readonly InboxConversationSnapshot[]): (ApprovalRow | ProposalRow)[] {
  const rows: (ApprovalRow | ProposalRow)[] = []
  for (const { sourceNode, sourceName, chatId, project, turn, history = [] } of conversations) {
    const base = { sourceNode, sourceName, chatId, project }
    if (turn?.chatId === chatId) {
      for (const approval of turn.approvals) {
        if (approval.state !== 'asking') continue
        rows.push({
          ...base, kind: 'approval', turnId: turn.turnId, botId: turn.botId, approval,
          id: 'chat:' + JSON.stringify(['approval', sourceNode, chatId, turn.turnId, approval.id]),
          since: approval.askedAt ?? 0,
        })
      }
    }

    const messageIds = new Set(history.map(message => message.id))
    const completed = new Set(history.map(message => message.sparkyProposalResult?.proposalId))
    for (const { id, at, role, card } of history) {
      if (role !== 'assistant' || id === undefined || card?.kind !== 'proposal' || !card.available
        || completed.has(id) || messageIds.has('result-' + id)) continue
      rows.push({
        ...base, kind: 'proposal', proposalId: id, proposal: card, since: at,
        id: 'chat:' + JSON.stringify(['proposal', sourceNode, chatId, id]),
      })
    }
  }
  return rows.sort(compareInboxRows)
}

export function projectInboxProposal(
  { chatId, proposalId, at, card, label }: InboxProposal,
  source: Pick<InboxConversationSnapshot, 'sourceNode' | 'sourceName' | 'project'>,
): ProposalRow {
  return {
    ...source, kind: 'proposal', chatId, proposalId, label, proposal: card, since: at,
    id: 'chat:' + JSON.stringify(['proposal', source.sourceNode, chatId, proposalId]),
  }
}

function taskActions(project: InboxProject, task: Task, item: NeedsYouItem, today: number): InboxTaskAction[] {
  const actions: InboxTaskAction[] = []
  const request = task.mergeRequest
  const awaitingMerge = task.dispatchState === 'awaiting_merge'
  const pullRequest = item.pr ?? task.pr ?? request?.pr
  if (pullRequest !== undefined) actions.push({ kind: 'open-pull-request', pr: pullRequest })
  if (task.conflicts?.length || task.dispatchState === 'failed') return actions

  const card = mergeCardState(project, task)
  const mergeDecision = card !== undefined && manualMergeLine(task, project.selfRepair !== false, today) === undefined
  const sensitive = card === undefined ? undefined : sensitiveMergeApproval(task)
  if (sensitive !== undefined) actions.push({ kind: 'merge', requestId: sensitive.request, label: 'Approve and merge' })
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
export function projectInbox({ project, sourceNode, tasks, messages = [], plan, activeIds, waitingIds }: InboxProjectSnapshot, now: number): ProjectRow[] {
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
    const canApproveSensitive = mergeCardState(project, task) !== undefined && sensitiveMergeApproval(task) !== undefined
    const manualMergePr = item.action === 'open-pull-request' && !wasMerged(task) && !canApproveSensitive
      && manualMergeLine(task, project.selfRepair !== false, today)?.startsWith('Needs a manual merge on GitHub:')
      ? item.pr : undefined
    taskRows.set(task.id, {
      ...base, id: id('task', task.id), kind: 'task', task, reason: item.reason, since: item.since,
      sourceNode: item.ownerNode ?? sourceNode, sourceName: task.ownerName,
      actions: taskActions(project, task, item, today), reminders: [],
      ...(item.waitingTasks === undefined ? {} : { waitingTasks: item.waitingTasks }),
      ...(manualMergePr === undefined ? {} : { manualMergePr }),
    })
  }

  const questions = new Map<string, QuestionRow>()
  const unfinished = tasks.filter(task => task.status !== 'Done' && !wasMerged(task))
  for (const message of [...messages].sort((a, b) => a.ts - b.ts || compareIds(b.id, a.id))) {
    if (message.to !== 'person' || message.ok === true || message.action?.kind === 'accept-rule') continue
    const task = message.taskId === undefined ? undefined : byId.get(message.taskId)
    if (task !== undefined && (task.status === 'Done' || personApprovalLine(task) !== undefined
      || settledBy(message, taskId => byId.get(taskId)) !== undefined)) continue

    const taskRow = task === undefined ? undefined : taskRows.get(task.id)
    if (taskRow !== undefined && isReviewReminder(message, taskRow)) {
      taskRow.reminders.push(message)
      continue
    }
    const rowId = message.key === undefined
      ? id('question', 'message', message.id)
      : id('question', 'key', message.taskId, message.key)
    const previous = questions.get(rowId)
    const reminders = previous?.reminders ?? []
    if (previous !== undefined && previous.message.id !== message.id) reminders.push(previous.message)
    const waitingTasks = taskRow?.waitingTasks ?? (task !== undefined && message.action !== undefined
      ? waitersOf(unfinished, task.id).size : 0)
    questions.set(rowId, {
      ...base, id: rowId, kind: 'question', task, message, reminders, since: previous?.since ?? message.ts,
      ...(waitingTasks > 0 ? { waitingTasks } : {}),
      sourceNode: message.from, sourceName: message.fromName,
    })
  }

  const rows: ProjectRow[] = [...taskRows.values(), ...questions.values()]
  if (plan?.state === 'plan_proposed' && plan.projectId === project.id) {
    rows.push({ ...base, id: id('plan', plan.id), kind: 'plan', plan, since: plan.createdAt, sourceName: plan.byName })
  }
  return rows.sort(compareInboxRows)
}
