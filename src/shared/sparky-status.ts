/**
 * What a project's Sparky chat shows when the person asks where things stand: what merged lately, what runs now,
 * and what waits on the person, grouped by the kind of decision. Pure and deterministic, for the core (the snapshot
 * Sparky's answer reads) and the window (the cards and their buttons) alike.
 */
import type { CoordinationAction, CoordinationMessage, Project, Task, WorkState } from './contract'
import type { ProjectTheme } from './themes'
import { cycleTasks } from './cycles'
import { SPARKY_GROUPS, type SparkyGroup } from './desks'
import { wasMerged } from './leftover'
import { mergeCardState, ownerMergeLine } from './merges'
import { shortNodeName } from './projects-across-nodes'
import { canReviewAgain, reviewCardLine } from './review'
import { MERGE_CHECK_TIMEOUT, noticeLine, repairsToday, type ReviewExit, reviewExit } from './review-exits'
import { noticeKind, noticeParts } from './sparky-notes'
import { pullLabel, taskLabel, waitingFor } from './tasks'

/** A kind of decision the person makes, in the order the chat shows them. */
export type Decision = SparkyGroup
export const DECISIONS: readonly Decision[] = SPARKY_GROUPS

/** How each group is named on its card. */
export const DECISION_LABELS: Readonly<Record<Decision, string>> = {
  look: 'Look and approve',
  decide: 'Decide',
  conflicts: 'Conflicts with main',
  'too-large': 'Too large to review',
  rounds: 'Stopped after review rounds',
  checks: 'Checks failed',
  cancelled: 'Review cancelled',
  waiting: 'Waiting on another task',
  running: 'Running or merging',
}

/** A button on a card: each one is a call the person's own click already makes on the board. */
export type DeskAction = 'approve' | 'review-again' | 'drop-wait' | 'start' | 'send-back'

/** How each button reads. */
export const ACTION_LABELS: Readonly<Record<DeskAction, string>> = {
  approve: 'Approve',
  'review-again': 'Review again',
  'drop-wait': 'Drop the wait',
  start: 'Start',
  'send-back': 'Send back',
}

/** One thing that waits, with its plain reason. */
export interface StatusItem {
  taskId?: string
  code?: string
  name: string
  reason: string
  pr?: string
  /** For a wait: the task it waits for. */
  parentId?: string
  /** Sparky's open questions about it, with the action each one offers. */
  messages?: Array<{ id: string; action?: CoordinationAction['kind'] }>
}

export interface StatusGroup {
  decision: Decision
  label: string
  items: StatusItem[]
  /** How many more there are than the card lists. */
  more: number
}

export interface MergedItem { taskId: string; code?: string; name: string; pr?: string; by?: string; at: number }
export interface RunningItem { taskId: string; code?: string; name: string; agent: string; computer: string; state: 'working' | 'queued'; activity?: string }

export interface SparkyStatus {
  at: number
  merged: MergedItem[]
  running: RunningItem[]
  groups: StatusGroup[]
  computers?: Array<{ name: string; state: 'here' | 'online' | 'offline'; lastSeenAt?: number; waiting: string[] }>
  failures?: string
}

export function computerStatusText(status: SparkyStatus): string {
  return (status.computers ?? []).map(computer => {
    const seen = computer.state === 'here' ? 'this computer, seen now'
      : computer.state + ', last seen ' + (computer.lastSeenAt === undefined ? 'unknown' : new Date(computer.lastSeenAt).toISOString())
    const tasks = computer.waiting.slice(0, 5).join(', ')
    const more = computer.waiting.length > 5 ? ' and ' + (computer.waiting.length - 5) + ' more' : ''
    return [computer.name, ' (' + seen + '). Waiting on it: ', tasks || 'nothing', more, '.'].join('')
  }).join('\n')
}

/** One line of a proactive message: what happened to which task. */
export interface NewsItem {
  what: 'merged' | 'approved' | 'needs-you' | 'review-cancelled' | 'sparky'
  taskId?: string
  code?: string
  name: string
  line: string
  pr?: string
}

/** What the app drew as cards in a Sparky chat. The model never reads these. */
export type SparkyCard =
  | { kind: 'status'; status: SparkyStatus }
  | { kind: 'workload'; charts: import('./sparky-workload').WorkloadCharts }
  | { kind: 'news'; items: NewsItem[] }
  | { kind: 'done'; action: DeskAction; taskIds: string[] }
  | { kind: 'proposal'; intro: string; rows: Array<{
    label: string; details: string[]; setting?: true
    theme?: { current: ProjectTheme | null; proposed: ProjectTheme | null }
  }>; available: boolean }

/** Whether a message completes the running turn. */
export function isSparkyAnswer(card: SparkyCard | undefined): boolean {
  return card === undefined || card.kind === 'proposal' || card.kind === 'workload'
}

const DAY_MS = 24 * 60 * 60_000
const MOST_MERGED = 10
const MOST_RUNNING = 25
const MOST_ITEMS = 25
const MOST_REASON = 240

/** The group of each review exit the card can name. A reason missing here goes by its kind. */
const BY_REASON: Readonly<Record<string, Decision>> = {
  'the reviewer asks you to look': 'look',
  'the pull request has conflicts': 'conflicts',
  'the diff was too large for the reviewer': 'too-large',
  'the review was too large to share with another computer': 'too-large',
  'it is larger than the merge limit': 'too-large',
  'both reviewers ran out of time': 'too-large',
  'the reviewer ran out of time twice': 'too-large',
  'the reviewer sent it back three times': 'rounds',
  'three review attempts failed': 'rounds',
  'checks failed': 'checks',
  'the checks changed tracked files': 'checks',
  'the checks need the person': 'checks',
  'untouched tests failed': 'checks',
  'the reviewer gave no clear verdict': 'cancelled',
  'the reviewer was the author': 'cancelled',
  'the person stopped it': 'cancelled',
}

/**
 * @returns the group a review notice's way out belongs to: a cause that passes is a cancelled review, one where
 *   nothing is stuck is still running, and anything else only the person settles is theirs to decide.
 */
export function decisionOf(notice: string): Decision | undefined {
  return decisionForExit(reviewExit(notice))
}

/** @returns the group of a way out of a notice; none for news of a merge, or for no notice at all. */
export function decisionForExit(exit: Pick<ReviewExit, 'kind' | 'reason'>): Decision | undefined {
  if (exit.reason === 'merged' || exit.reason === 'nothing') return undefined
  return BY_REASON[exit.reason] ?? (exit.kind === 'retry' ? 'cancelled' : exit.kind === 'none' ? 'running' : 'decide')
}

const cut = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= MOST_REASON ? flat : `${flat.slice(0, MOST_REASON - 1)}…`
}

const codeNumber = (item: { code?: string }): number => Number(/(\d+)$/.exec(item.code ?? '')?.[1] ?? Number.MAX_SAFE_INTEGER)
const byCode = (a: { code?: string; name: string }, b: { code?: string; name: string }): number => codeNumber(a) - codeNumber(b) || a.name.localeCompare(b.name)

/** When a task's work was merged, as the app recorded it. */
function mergedAt(task: Task): number {
  return task.mergeRequest?.mergedAt ?? task.proof?.find(line => line.status === 'passed' && /^Merged\b/.test(line.label))?.at ?? task.updatedAt
}

const questionGroup = (message: CoordinationMessage): Decision =>
  message.action?.kind === 'drop-wait' ? 'waiting' : noticeKind(message) === 'rounds' ? 'rounds' : 'decide'

/** Where one task stands, when it waits on the person or runs through a review or a merge. */
function classify(project: Project, task: Task, board: readonly Task[], pending: boolean, today: number): { decision: Decision; reason: string; parentId?: string } | undefined {
  const sparky = project.selfRepair !== false
  if (task.conflicts !== undefined) return { decision: 'decide', reason: 'Changed on two computers. Open it and pick the value to keep.' }
  if (task.dispatchState === 'failed') return { decision: 'decide', reason: `Stopped trying: ${task.error ?? 'its runs failed twice in a row'}.` }
  const merge = mergeCardState(project, task)
  if (task.mergeRequest !== undefined && (merge === 'blocked' || merge === 'retry') && MERGE_CHECK_TIMEOUT.test(task.mergeRequest.reason)) {
    return { decision: 'running', reason: noticeLine(task.mergeRequest.reason, sparky, task.repair, task.mergeRequest.tries ?? 0, today) }
  }
  if (task.mergeRequest !== undefined && merge !== undefined && merge !== 'merged' && merge !== 'merging') {
    const pr = pullLabel(task.mergeRequest.pr)
    return { decision: 'decide', reason: merge === 'ready' ? `Ready to merge${pr === '' ? '' : ` ${pr}`}. Accept it on its card on the board.` : `Its merge waits${task.mergeRequest.reason === '' ? '' : `: ${task.mergeRequest.reason}`}. Look at it on its card on the board.` }
  }
  const owner = ownerMergeLine(project, task)
  if (owner !== undefined) return { decision: 'running', reason: owner }
  if (task.reviewNotice !== undefined && task.reviewNotice !== '') {
    const decision = decisionOf(task.reviewNotice)
    return decision === undefined ? undefined : { decision, reason: noticeLine(task.reviewNotice, sparky, task.repair, undefined, today) }
  }
  if (pending) return { decision: 'running', reason: reviewCardLine(project.review, task, task.reviews?.find(review => review.id === task.reviewAttempt), sparky, today, project.reviewRoundLimit) }
  if (task.dispatchState === 'awaiting_merge' || task.mergeRequest?.state === 'merging') return { decision: 'running', reason: 'Approved. Waiting for its merge.' }
  if (task.status === 'Review' && task.result !== undefined && task.dispatchState === undefined) {
    return project.review === 'reviewer' ? { decision: 'running', reason: 'Waiting for its review.' } : { decision: 'look', reason: 'Ready for your review.' }
  }
  if (task.status === 'Backlog') {
    const stuck = stuckParent(task, board)
    if (stuck !== undefined) return { decision: 'waiting', reason: `Waits for ${taskLabel(stuck)}, which is stuck in Review.`, parentId: stuck.id }
  }
  return undefined
}

/**
 * The task a task waits for that is stuck in Review. Such a wait lasts until someone moves it: the same rule
 * Sparky asks about.
 * @param board - the project's board.
 */
export function stuckParent(task: Pick<Task, 'parents'>, board: readonly Task[]): Task | undefined {
  return (task.parents ?? []).map(id => board.find(each => each.id === id)).find(parent => parent !== undefined && parent.status === 'Review' && parent.reviewNotice !== undefined && reviewExit(parent.reviewNotice).kind !== 'none')
}

/**
 * The tasks of a project that run now or wait for their turn, as its status lists them.
 * @param board - the project's board, every cycle.
 */
export function runningTasks(project: Project, board: readonly Task[]): Task[] {
  return cycleTasks(project, board)
    .filter(task => task.status !== 'Done' && !wasMerged(task) && (task.status === 'In progress' || task.dispatchState === 'working' || task.dispatchState === 'queued'))
    .sort(byCode)
    .slice(0, MOST_RUNNING)
}

export interface StatusInput {
  project: Project
  /** The project's board, every cycle. */
  tasks: readonly Task[]
  /** The project's coordination messages. */
  messages: readonly CoordinationMessage[]
  /** What agents work on now, on this computer: each run's task and state, and the rest of it when it is known. */
  work: readonly (Pick<WorkState, 'taskId' | 'state'> & Partial<WorkState>)[]
  /** An agent's name by id, on this computer. */
  agentName: (id: string) => string | undefined
  /** This computer's name. */
  here: string
  now: number
  /** The groups the project's desk shows; every group when absent. */
  groups?: readonly Decision[]
}

/**
 * The project as it stands now. The same input gives the same snapshot, in the same order.
 * @returns what merged in the last day, what runs, and what waits on the person by kind of decision.
 */
export function sparkyStatus(input: StatusInput): SparkyStatus {
  const { project, messages, work, now } = input
  const board = input.tasks
  const today = repairsToday(board, now)
  const tasks = cycleTasks(project, board)

  const merged: MergedItem[] = tasks
    .filter(task => wasMerged(task) && now - mergedAt(task) <= DAY_MS)
    .map(task => {
      const pr = task.pr ?? task.mergeRequest?.pr
      const by = (task.mergeRequest?.mergedBy ?? /^Merged by (.+?)\.?$/.exec(task.reviewNotice ?? '')?.[1])?.replace(/^Merged by /, '')
      return { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, ...(pr === undefined ? {} : { pr }), ...(by === undefined ? {} : { by }), at: mergedAt(task) }
    })
    .sort((a, b) => b.at - a.at || byCode(a, b))
    .slice(0, MOST_MERGED)

  const running: RunningItem[] = runningTasks(project, board)
    .map(task => {
      const run = work.find(each => each.taskId === task.id)
      const agent = (task.agentId === undefined ? undefined : input.agentName(task.agentId)) ?? task.agentName ?? 'An agent'
      const state: RunningItem['state'] = (run?.state ?? task.dispatchState) === 'queued' ? 'queued' : 'working'
      return { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, agent, computer: shortNodeName(task.ownerName ?? input.here), state, ...(run?.activity === undefined ? {} : { activity: cut(run.activity) }) }
    })
  const runningIds = new Set(running.map(each => each.taskId))

  const items = new Map<string, StatusItem & { decision: Decision }>()
  for (const task of tasks) {
    if (task.status === 'Done' || wasMerged(task) || runningIds.has(task.id)) continue
    const pending = task.reviews?.some(review => review.id === task.reviewAttempt && (review.state === 'queued' || review.state === 'reviewing')) === true
    const found = classify(project, task, board, pending, today)
    if (found === undefined) continue
    const pr = task.pr ?? task.mergeRequest?.pr
    items.set(task.id, { decision: found.decision, taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, reason: cut(found.reason), ...(pr === undefined ? {} : { pr }), ...(found.parentId === undefined ? {} : { parentId: found.parentId }) })
  }

  // Sparky's open questions join their task's item, so a task shows once; one about a computer stands alone.
  const open = messages.filter(message => message.to === 'person' && message.ok !== true).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
  for (const message of open) {
    const task = message.taskId === undefined ? undefined : board.find(each => each.id === message.taskId)
    if (message.taskId !== undefined && (task === undefined || task.status === 'Done' || !tasks.includes(task))) continue
    const asked = { id: message.id, ...(message.action === undefined ? {} : { action: message.action.kind }) }
    const parentId = message.action?.kind === 'drop-wait' ? message.action.parentId : undefined
    const headline = cut(noticeParts(message, task).headline)
    const key = task?.id ?? `message:${message.id}`
    const item = items.get(key)
    if (item === undefined) {
      items.set(key, {
        decision: task === undefined ? 'decide' : questionGroup(message),
        ...(task === undefined ? { name: 'Computer health' } : { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name }),
        reason: headline,
        ...(task?.pr === undefined ? {} : { pr: task.pr }),
        ...(parentId === undefined ? {} : { parentId }),
        messages: [asked],
      })
      continue
    }
    item.messages = [...(item.messages ?? []), asked]
    if (parentId !== undefined) item.parentId ??= parentId
    // What runs by itself is not a question: once Sparky asks, the person's answer is what moves it.
    if (item.decision === 'running') {
      item.decision = questionGroup(message)
      item.reason = headline
    }
  }

  const groups: StatusGroup[] = DECISIONS.flatMap(decision => {
    const all = [...items.values()].filter(item => item.decision === decision).map(({ decision: _decision, ...item }) => item).sort(byCode)
    return all.length === 0 ? [] : [{ decision, label: DECISION_LABELS[decision], items: all.slice(0, MOST_ITEMS), more: Math.max(0, all.length - MOST_ITEMS) }]
  })
  return forDesk({ at: now, merged, running, groups }, input.groups)
}

/**
 * The snapshot with only the groups a desk shows. What waits on the person in a group the desk leaves out still
 * shows, under Decide, so nothing that needs them is ever hidden; what runs by itself is left out.
 * @param groups - the desk's groups; every group when absent.
 */
export function forDesk(status: SparkyStatus, groups?: readonly Decision[]): SparkyStatus {
  if (groups === undefined) return status
  const shown = new Set<Decision>([...groups, 'decide'])
  const folded = status.groups.filter(group => !shown.has(group.decision) && group.decision !== 'running')
  if (folded.length === 0 && status.groups.every(group => shown.has(group.decision))) return status
  const decide = [...(status.groups.find(group => group.decision === 'decide')?.items ?? []), ...folded.flatMap(group => group.items)].sort(byCode)
  const more = [status.groups.find(group => group.decision === 'decide'), ...folded].reduce((sum, group) => sum + (group?.more ?? 0), 0)
  return {
    ...status,
    groups: DECISIONS.flatMap(decision => {
      if (!shown.has(decision)) return []
      if (decision !== 'decide') return status.groups.filter(group => group.decision === decision)
      return decide.length === 0 ? [] : [{ decision, label: DECISION_LABELS.decide, items: decide.slice(0, MOST_ITEMS), more: more + Math.max(0, decide.length - MOST_ITEMS) }]
    }),
  }
}

const label = (item: { code?: string; name: string }): string => taskLabel(item)
const pullOf = (pr: string | undefined): string => {
  const pull = pullLabel(pr)
  return pull === '' ? '' : ` (${pull})`
}

/** The snapshot in plain lines: the card's text, and what Sparky's answer reads. */
export function statusText(status: SparkyStatus): string {
  const lines: string[] = []
  lines.push(status.merged.length === 0 ? 'Merged in the last day: nothing.' : `Merged in the last day: ${status.merged.map(each => `${label(each)}${pullOf(each.pr)}`).join('; ')}.`)
  lines.push(status.running.length === 0 ? 'Running now: nothing.' : `Running now: ${status.running.map(each => `${label(each)} · ${each.agent} on ${each.computer}${each.state === 'queued' ? ' (queued)' : ''}`).join('; ')}.`)
  const waiting = status.groups.filter(group => group.decision !== 'running')
  if (waiting.length === 0) lines.push('Nothing waits on the person.')
  for (const group of status.groups) {
    const head = group.decision === 'running' ? group.label : `Waiting on the person, ${group.label}`
    lines.push(`${head}:`)
    for (const item of group.items) lines.push(`- ${label(item)}: ${item.reason}`)
    if (group.more > 0) lines.push(`- and ${group.more} more`)
  }
  return lines.join('\n')
}

/** The buttons a group offers, in order. What runs by itself has none. */
export function actionsFor(decision: Decision): DeskAction[] {
  switch (decision) {
    case 'look': return ['approve', 'send-back']
    case 'decide': return ['start', 'review-again', 'send-back']
    case 'conflicts': return ['review-again', 'send-back']
    case 'too-large': return ['approve', 'review-again', 'send-back']
    case 'rounds': return ['approve', 'review-again', 'send-back']
    case 'checks': return ['send-back', 'review-again']
    case 'cancelled': return ['review-again', 'start']
    case 'waiting': return ['drop-wait', 'start']
    case 'running': return []
  }
}

const busy = (task: Pick<Task, 'dispatchState'>): boolean => task.dispatchState === 'awaiting_merge' || task.dispatchState === 'working' || task.dispatchState === 'queued'

/**
 * Whether a button applies to a task as it is now, by the same rules as the board's own buttons.
 * @param board - the project's board, for what a task waits on.
 */
export function canDo(action: DeskAction, task: Task, item: Pick<StatusItem, 'parentId' | 'messages'>, board: readonly Task[]): boolean {
  switch (action) {
    case 'approve':
    case 'send-back':
      return task.status === 'Review' && !wasMerged(task) && !busy(task)
    case 'review-again':
      return canReviewAgain(task) || (task.status === 'Review' && item.messages?.some(message => message.action === 'review-again') === true)
    case 'drop-wait':
      return item.parentId !== undefined && (task.parents ?? []).includes(item.parentId)
    case 'start':
      return task.status === 'Backlog' && (task.agentId !== undefined || task.ownerNode !== undefined)
        && (task.dispatchState === undefined || task.dispatchState === 'held' || task.dispatchState === 'failed')
        && (waitingFor(board).get(task.id)?.length ?? 0) === 0
  }
}

/** "A", "A and B", "A, B and C". */
export function listed(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** A task a button was pressed for, and the one it waited for, for a wait that was dropped. */
export interface ActedOn { label: string; parent?: string }

/**
 * The line the chat shows after a button: what the person did, then what could not be done and why.
 * @param note - the note sent back with the work.
 */
export function actionLine(action: DeskAction, done: readonly ActedOn[], failed: ReadonlyArray<ActedOn & { reason: string }> = [], note?: string): string {
  const names = listed(done.map(each => each.label))
  const said = done.length === 0 ? '' : action === 'approve' ? `You approved ${names}.`
    : action === 'review-again' ? `You asked for another review of ${names}.`
    : action === 'start' ? `You started ${names}.`
    : action === 'send-back' ? `You sent ${names} back${note === undefined || note.trim() === '' ? '' : ` with your note: ${note.trim()}`}${/[.!?…]$/.test(note?.trim() ?? '') ? '' : '.'}`
    : done.map(each => `${each.label} no longer waits${each.parent === undefined ? '' : ` for ${each.parent}`}.`).join(' ')
  const failures = failed.map(each => `${each.label} could not: ${each.reason.replace(/[.\s]+$/, '')}.`)
  return [said, ...failures].filter(part => part !== '').join(' ')
}

/** The plain text of a proactive message: one line per thing that happened. */
export function newsText(items: readonly NewsItem[]): string {
  return items.map(item => (item.what === 'sparky' ? item.line : `${label(item)}: ${item.line}`)).join('\n')
}
