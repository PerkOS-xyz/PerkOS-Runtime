/**
 * What a project's Sparky chat shows when the person asks where things stand: what merged lately, what runs now,
 * and what waits on the person, grouped by the kind of decision. Pure and deterministic, for the core (the snapshot
 * Sparky's answer reads) and the window (the cards and their buttons) alike.
 */
import type { CoordinationAction, CoordinationMessage, MergeStall, Project, Task, TaskStatus, WorkState } from './contract'
import { isBuilderWait } from './activity'
import { builderIdleText, type WaitingGroup } from './builder-idle'
import type { ProjectTheme } from './themes'
import { cycleTasks } from './cycles'
import { SPARKY_GROUPS, type SparkyGroup } from './desks'
import { wasMerged } from './leftover'
import { mergeCardState, ownerMergeLine } from './merges'
import { shortNodeName } from './projects-across-nodes'
import { canReviewAgain, reviewCardLine } from './review'
import { canRepairTask, CHECKS_WITHOUT_CHANGE, isWorkRetryNotice, mergeAgainAfter, mergeAgainTries, MERGE_CHECK_TIMEOUT, PERSON_ACTIONS, noticeLine, personApprovalLine, repairsToday, type ReviewExit, reviewExit, UNTOUCHED_FAILURES } from './review-exits'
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
  causeCode?: string
  since?: number
  repairing?: boolean
  personAction?: string
  activity?: { phase: 'review' | 'merge'; agent?: string; computer: string; state: 'working' | 'queued' }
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
export interface RunningItem { taskId: string; code?: string; name: string; agent: string; computer: string; state: 'working' | 'queued' | 'idle'; activity?: string; phase?: 'build' | 'checks' }

export interface SparkyStatus {
  at: number
  merged: MergedItem[]
  running: RunningItem[]
  groups: StatusGroup[]
  idleReason?: string
  waitingGroups?: WaitingGroup[]
  computers?: Array<{ name: string; state: 'here' | 'online' | 'offline'; lastSeenAt?: number; waiting: string[] }>
  localUpdate?: string
  failures?: string
  mainThreadWarning?: string
  summary?: {
    counts: Record<TaskStatus, number>
    doneLastDay: number
    mergedCount: number
    since?: number
    needsYou: string[]
    open: Array<Pick<StatusItem, 'code' | 'name' | 'reason' | 'pr'> & { taskId: string; agent: string; computer: string }>
    freeComputers: string[]
  }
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

export const REPLACED_PROPOSAL = 'Replaced by the newer proposal below'

/** What the app drew as cards in a Sparky chat. The model never reads these. */
export type SparkyCard =
  | { kind: 'status'; status: SparkyStatus }
  | { kind: 'workload'; charts: import('./sparky-workload').WorkloadCharts }
  | { kind: 'news'; items: NewsItem[] }
  | { kind: 'done'; action: DeskAction; taskIds: string[] }
  | { kind: 'proposal'; intro: string; rows: Array<{
    label: string; details: string[]; setting?: true
    theme?: { current: ProjectTheme | null; proposed: ProjectTheme | null }
  }>; available: boolean; buttonOnly?: true; folderProjectId?: string; deskSetup?: true; unavailableReason?: string; replaces?: string[]
    missingProjects?: { projectId: string; name: string }[]; retryResult?: string }

/** Whether a message completes the running turn. */
export function isSparkyAnswer(card: SparkyCard | undefined): boolean {
  return card === undefined || card.kind === 'proposal' || card.kind === 'workload'
}

const DAY_MS = 24 * 60 * 60_000
const MOST_MERGED = 10
const MOST_RUNNING = 25
const MOST_ITEMS = 25
const MOST_REASON = 240
const APPROVED_FOR_MERGE = 'Approved by you, waiting for its merge'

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

const shorten = (text: string, limit: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}
const cut = (text: string): string => shorten(text, MOST_REASON)

const codeNumber = (item: { code?: string }): number => Number(/(\d+)$/.exec(item.code ?? '')?.[1] ?? Number.MAX_SAFE_INTEGER)
const byCode = (a: { code?: string; name: string }, b: { code?: string; name: string }): number => codeNumber(a) - codeNumber(b) || a.name.localeCompare(b.name)

/** When a task's work was merged, as the app recorded it. */
function mergedAt(task: Task): number {
  return task.mergeRequest?.mergedAt ?? task.proof?.find(line => line.status === 'passed' && /^Merged\b/.test(line.label))?.at ?? task.updatedAt
}

const questionGroup = (message: CoordinationMessage): Decision =>
  message.action?.kind === 'drop-wait' ? 'waiting' : noticeKind(message) === 'rounds' ? 'rounds' : 'decide'

const NEXT_PERSON_ACTION: Readonly<Record<string, string>> = {
  'the builder still declined after a size retry': 'Resize the task on the board.',
  'both reviewers ran out of time': 'Review the work yourself on the task card.',
  'the reviewer ran out of time twice': 'Review the work yourself on the task card.',
  'the reviewer round limit was reached': 'Record your review decision on the task card.',
  'the reviewer sent it back three times': 'Record your review decision on the task card.',
  'diff too large for every reviewer': 'Review the work yourself on the task card.',
  'the reviewer asks you to decide': 'Record your decision on the task card after reading the reviewer’s question.',
  'the reviewer asks you to look': 'Record your decision on the task card after checking what the reviewer asked you to look at.',
  'the person stopped it': 'Review the work yourself on the task card.',
  'it is larger than the merge limit': 'Raise the merge limit in Project settings.',
  'the checks need the person': 'Resolve the check setup shown on the card in Project settings.',
  'the latest main could not be brought in': 'Send the work back with a note about the conflict.',
  'main conflicted with it again after 3 resolutions': 'Split the change into smaller tasks.',
  'tests it did not change keep failing': 'Check the failing tests on the default branch.',
  'waiting for a fresh approval': 'Approve the task again from its card.',
}

function personActionFor(reason: string): string | undefined {
  return NEXT_PERSON_ACTION[reason] ?? PERSON_ACTIONS[reason]
}

/** Current merge evidence for Sparky's task records and status. */
export function mergeBlock(project: Project, task: Task, today: number): { reason: string; next: string; automatic?: boolean } | undefined {
  if (task.status !== 'Review' || task.dispatchState !== 'awaiting_merge') return undefined
  const card = task.mergeRequest
  const blockedCard = card?.state === 'blocked'
  const reason = blockedCard ? card.reason : task.reviewNotice
  if (!reason) return undefined
  const exit = reviewExit(reason)
  if (!blockedCard && exit.reason !== 'the pull request has conflicts'
    && !reason.startsWith('Needs a manual merge on GitHub:') && !reason.startsWith(CHECKS_WITHOUT_CHANGE)) return undefined
  if (exit.reason === 'the pull request has conflicts') {
    return canRepairTask(project.selfRepair !== false, task.repair, today)
      ? { reason, next: 'Sparky brings the latest main next.', automatic: true }
      : { reason, next: 'Resolve the conflicts and merge the pull request on GitHub.' }
  }
  if (reason.startsWith(CHECKS_WITHOUT_CHANGE)) {
    return { reason, next: 'Fix the failing checks on the default branch so the merge can retry.' }
  }
  if (blockedCard && task.approvalBy === 'person' && task.approvedHead === card.head && mergeAgainAfter(reason, card.tries ?? 0) !== undefined) {
    return { reason, next: 'The merge runs again by itself.', automatic: true }
  }
  if (exit.reason === 'it is larger than the merge limit') {
    return { reason, next: 'Split the change or merge the pull request manually on GitHub.' }
  }
  const next = MERGE_CHECK_TIMEOUT.test(reason) ? 'Review the current change and approve it again from the task card.'
    : personActionFor(exit.reason) ?? 'Open the merge card and address the reason shown there.'
  return { reason, next }
}

type Classification = Pick<StatusItem, 'reason' | 'parentId' | 'causeCode' | 'repairing' | 'personAction' | 'activity'> & {
  decision: Decision
  sinceField?: string
  since?: number
}

function classify(input: StatusInput, task: Task, today: number): Classification | undefined {
  const { project, tasks: board, details } = input
  const sparky = project.selfRepair !== false
  if (details !== undefined && task.dispatchState === 'after_update') return { decision: 'running', reason: 'Paused while the app updates. The task resumes after the update.', causeCode: 'app-updating', sinceField: 'dispatchState', repairing: true }
  if (task.conflicts !== undefined) return { decision: 'decide', reason: 'Changed on two computers. Open it and pick the value to keep.', causeCode: 'concurrent-edits', personAction: 'Pick the value to keep on the task card.', sinceField: 'conflicts' }
  if (task.dispatchState === 'failed' || (details !== undefined && task.dispatchState === 'held' && task.error)) return { decision: 'decide', reason: `Stopped trying: ${task.error ?? 'its runs failed twice in a row'}.`, causeCode: 'dispatch-failed', personAction: 'Start the task again from its card.', sinceField: 'dispatchState' }
  const merge = mergeCardState(project, task)
  const card = task.mergeRequest
  if (card !== undefined && (merge === 'blocked' || merge === 'retry')) {
    const timedOut = MERGE_CHECK_TIMEOUT.test(card.reason)
    const retrying = merge === 'retry' || task.approvalBy === 'person' && task.approvedHead === card.head
      && mergeAgainAfter(card.reason, card.tries ?? 0) !== undefined
    if (details === undefined ? timedOut : retrying && (timedOut || UNTOUCHED_FAILURES.test(card.reason))) {
      const reason = noticeLine(card.reason, sparky, task.repair, card.tries ?? 0, today)
      return { decision: 'running', reason: timedOut ? reason : `${card.reason}. The merge runs again by itself.`,
        causeCode: timedOut ? 'merge-check-timeout' : 'untouched-tests-failed', repairing: true, sinceField: 'mergeRequest' }
    }
  }
  const block = mergeBlock(project, task, today)
  if (block !== undefined) {
    const exit = reviewExit(block.reason)
    const reason = shorten(block.reason, MOST_REASON - block.next.length - 2)
    return { decision: block.automatic ? 'running' : 'decide', reason: `${reason}${/[.!?…]$/.test(reason) ? '' : '.'} ${block.next}`,
      causeCode: exit.reason === 'unknown' || exit.kind === 'none' ? 'merge-blocked' : causeCode(exit.reason),
      repairing: block.automatic, personAction: block.automatic ? undefined : block.next, sinceField: card?.state === 'blocked' ? 'mergeRequest' : 'reviewNotice' }
  }
  const autoMerge = task.approvalBy === 'person' && project.mergeAfterApproval && merge === 'ready' && task.approvedHead === card?.head
  if (card !== undefined && merge !== undefined && merge !== 'merged' && merge !== 'merging' && !autoMerge) {
    const pr = pullLabel(card.pr)
    const cause = reviewExit(card.reason)
    const exit = cause.reason === 'unknown' ? reviewExit(`Waiting for you: ${card.reason}`) : cause
    return merge === 'ready'
      ? { decision: 'decide', reason: `Ready to merge${pr === '' ? '' : ` ${pr}`}. Accept it on its card on the board.`, personAction: 'Accept the merge on its card.' }
      : { decision: 'decide', reason: `Its merge waits${card.reason === '' ? '' : `: ${card.reason}`}. Look at it on its card on the board.`,
          causeCode: exit.reason === 'unknown' || exit.kind === 'none' ? 'merge-blocked' : causeCode(exit.reason),
          personAction: MERGE_CHECK_TIMEOUT.test(card.reason) ? 'Review the current change and approve it again from the task card.'
            : personActionFor(exit.reason) ?? 'Open the merge card and address the reason shown there.', sinceField: 'mergeRequest' }
  }
  const review = task.reviews?.find(record => record.id === task.reviewAttempt && (record.state === 'queued' || record.state === 'reviewing'))
  const owner = ownerMergeLine(project, task)
  const mergeNode = (task.dispatchState === 'awaiting_merge' || card?.state === 'merging') && owner === undefined ? project.merger?.nodeId : undefined
  const merging = (): Classification['activity'] => ({
    phase: 'merge', computer: details?.computers.get(mergeNode ?? task.ownerNode ?? '')
      ?? (mergeNode === undefined || mergeNode === task.ownerNode ? task.ownerName : undefined)
      ?? (mergeNode === undefined && task.ownerNode === undefined ? input.here : 'Computer unknown'),
    state: card?.state === 'merging' || owner?.startsWith('Merging on') ? 'working' : 'queued',
  })
  const approval = personApprovalLine(task)
  if (approval !== undefined && task.dispatchState !== 'awaiting_merge') return { decision: 'running', reason: approval }
  if (task.dispatchState === 'awaiting_merge' && (task.pr || card?.pr)
    && (task.approvalBy === 'person' || (task.approvalBy === undefined && task.reviewNotice === 'Person decided.'))
    && task.reviewNotice !== 'Merge stopped by the person.'
    && (merge === undefined || merge === 'merging' || autoMerge)) {
    return { decision: 'running', reason: APPROVED_FOR_MERGE, activity: merging() }
  }
  const offline = details?.offline.get(review?.nodeId ?? mergeNode ?? task.ownerNode ?? '')
  if (offline !== undefined && (review !== undefined || mergeNode !== undefined || task.dispatchState === 'awaiting_merge'
    || task.status === 'In progress' || task.dispatchState === 'queued' || task.dispatchState === 'working')) {
    return { decision: 'decide', reason: `Waiting for ${offline.name} to come online.`, causeCode: 'computer-offline', personAction: `Bring ${offline.name} online.`, since: offline.lastSeenAt === undefined ? undefined : Math.max(task.statusAt ?? task.updatedAt, offline.lastSeenAt) }
  }
  if (owner !== undefined && (details === undefined || owner !== 'Merge stopped by the person.')) return { decision: 'running', reason: owner, activity: merging() }
  if (details !== undefined && review !== undefined) return { decision: 'running', reason: reviewCardLine(project.review, task, review, sparky, today, project.reviewRoundLimit),
    activity: reviewActivity(review) }
  if (task.reviewNotice !== undefined && task.reviewNotice !== '') {
    const exit = reviewExit(task.reviewNotice)
    const decision = decisionForExit(exit)
    const retrying = isWorkRetryNotice(task.reviewNotice) || /^No reachable reviewer|^Available reviewers cannot guarantee/.test(task.reviewNotice)
      || mergeAgainTries(task) !== undefined
    const repairing = retrying || (exit.kind === 'retry' || exit.kind === 'another reviewer' || exit.kind === 'local reviewer' || exit.kind === 'send back' && task.agentId !== undefined)
      && (project.review === 'reviewer' || exit.reason === 'a test may add a secret') && canRepairTask(sparky, task.repair, today)
    return decision === undefined ? undefined : { decision, reason: noticeLine(task.reviewNotice, sparky, task.repair, details === undefined ? undefined : mergeAgainTries(task), today),
      ...(details !== undefined && exit.reason === 'waiting for a fresh approval' && { decision: 'look' as const }),
      ...((exit.kind !== 'none' || retrying) && { causeCode: causeCode(exit.reason), sinceField: 'reviewNotice', repairing }),
      personAction: personActionFor(exit.reason) }
  }
  if (review !== undefined) return { decision: 'running', reason: reviewCardLine(project.review, task, review, sparky, today, project.reviewRoundLimit),
    activity: reviewActivity(review) }
  if (task.dispatchState === 'awaiting_merge' || card?.state === 'merging') return { decision: 'running', reason: 'Approved. Waiting for its merge.', activity: merging() }
  if (task.status === 'Review' && task.result !== undefined && task.dispatchState === undefined) {
    return project.review === 'reviewer' ? { decision: 'running', reason: 'Waiting for its review.' } : { decision: 'look', reason: 'Ready for your review.', personAction: 'Record your review decision on the task card.' }
  }
  if (task.status === 'Backlog') {
    const stuck = stuckParent(task, board)
    if (stuck !== undefined) return { decision: 'waiting', reason: `Waits for ${taskLabel(stuck)}, which is stuck in Review.`, parentId: stuck.id,
      causeCode: 'blocked-by-task', personAction: 'Drop the wait from the task card.' }
    if (details !== undefined && task.waitNotice) {
      const full = task.waitNotice.startsWith('Waits: every builder slot is taken')
      return { decision: full ? 'running' : 'decide', reason: task.waitNotice, causeCode: full ? 'builder-slots-full' : 'builder-unavailable',
        sinceField: 'waitNotice', repairing: full, personAction: 'Choose an available builder on the task card.' }
    }
  }
  return undefined
}

const reviewActivity = (review: NonNullable<Task['reviews']>[number]): Classification['activity'] => ({
  phase: 'review', agent: review.agentName, computer: review.nodeName, state: review.state === 'queued' ? 'queued' : 'working',
})

const causeCode = (reason: string): string => reason.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '')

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
export function runningTasks(project: Project, board: readonly Task[], details?: StatusInput['details']): Task[] {
  return (details?.complete ? [...board] : cycleTasks(project, board))
    .filter(task => details === undefined || (task.dispatchState !== 'after_update' && !details.offline.has(task.ownerNode ?? '')))
    .filter(task => task.status !== 'Done' && !wasMerged(task) && task.dispatchState !== 'awaiting_merge'
      && (task.status === 'In progress' || task.dispatchState === 'working' || task.dispatchState === 'queued'))
    .sort(byCode)
    .slice(0, details?.complete ? undefined : MOST_RUNNING)
}

export interface StatusInput {
  project: Project
  /** The project's board, every cycle. */
  tasks: readonly Task[]
  /** The project's coordination messages. */
  messages: readonly CoordinationMessage[]
  /** What agents work on now, on this computer: each run's task and state, and the rest of it when it is known. */
  work: readonly (Pick<WorkState, 'taskId' | 'state'> & Partial<WorkState>)[]
  linkedBuilderWait?: (task: Task) => string | undefined
  /** An agent's name by id, on this computer. */
  agentName: (id: string, nodeId?: string) => string | undefined
  /** This computer's name. */
  here: string
  now: number
  mergeStall?: MergeStall
  since?: number
  freeComputers?: string[]
  /** The groups the project's desk shows; every group when absent. */
  groups?: readonly Decision[]
  details?: {
    complete: boolean
    changedAt: (field: string, id: string) => number | undefined
    offline: ReadonlyMap<string, { name: string; lastSeenAt?: number }>
    computers: ReadonlyMap<string, string>
  }
}

/**
 * The project as it stands now. The same input gives the same snapshot, in the same order.
 * @returns what merged in the last day, what runs, and what waits on the person by kind of decision.
 */
export function sparkyStatus(input: StatusInput): SparkyStatus {
  const { project, messages, work, now } = input
  const board = input.tasks
  const today = repairsToday(board, now)
  const { details } = input
  const tasks = details?.complete ? board : cycleTasks(project, board)

  const since = input.since ?? now - DAY_MS
  const allMerged: MergedItem[] = board
    .filter(task => wasMerged(task) && mergedAt(task) <= now && (details?.complete || mergedAt(task) > since))
    .map(task => {
      const pr = task.pr ?? task.mergeRequest?.pr
      const by = (task.mergeRequest?.mergedBy ?? /^Merged by (.+?)\.?$/.exec(task.reviewNotice ?? '')?.[1])?.replace(/^Merged by /, '')
      return { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, ...(pr === undefined ? {} : { pr }), ...(by === undefined ? {} : { by }), at: mergedAt(task) }
    })
    .sort((a, b) => b.at - a.at || byCode(a, b))
  const merged = allMerged.slice(0, MOST_MERGED)

  const workByTask = new Map(work.map(run => [run.taskId, run]))
  const builderWait = (task: Task) => {
    const run = workByTask.get(task.id)
    if ((run?.state ?? task.dispatchState) !== 'queued') return undefined
    const activity = run?.activity ?? input.linkedBuilderWait?.(task)
    return isBuilderWait(activity) ? activity : undefined
  }
  const running: RunningItem[] = runningTasks(project, board, details)
    .map(task => {
      const run = workByTask.get(task.id)
      const agent = (task.agentId === undefined ? undefined : input.agentName(task.agentId, task.ownerNode)) ?? task.agentName ?? 'An agent'
      const currentState = run?.state ?? task.dispatchState
      const state: RunningItem['state'] = currentState === 'queued' || currentState === 'working' ? currentState : 'idle'
      const activity = builderWait(task) ?? (run?.activity === undefined ? undefined : cut(run.activity))
      return { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, agent, computer: shortNodeName(details?.computers.get(task.ownerNode ?? '') ?? task.ownerName ?? input.here), state, ...(activity === undefined ? {} : { activity }), ...(details && state !== 'idle' && { phase: run?.phase === 'checks' ? 'checks' as const : 'build' as const }) }
    })
  const runningIds = new Set(running.map(each => each.taskId))

  const items = new Map<string, StatusItem & { decision: Decision }>()
  for (const task of board) {
    if (task.status === 'Done' || wasMerged(task) || runningIds.has(task.id)) continue
    const found = classify(input, task, today)
    if (found === undefined) continue
    const pr = task.pr ?? task.mergeRequest?.pr
    const item: StatusItem & { decision: Decision } = { decision: found.decision, taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }),
      name: task.name, reason: cut(found.reason), ...(pr === undefined ? {} : { pr }), ...(found.parentId === undefined ? {} : { parentId: found.parentId }) }
    item.activity = found.activity
    if (details !== undefined) {
      item.causeCode = found.causeCode
      item.repairing = found.causeCode === undefined ? undefined : found.repairing ?? false
      item.since = found.causeCode === undefined ? undefined :
        found.since ?? (found.sinceField === 'mergeRequest' ? task.mergeRequest?.blockedAt : undefined)
        ?? (found.sinceField === undefined ? undefined : details.changedAt(found.sinceField, task.id))
        ?? (found.parentId === undefined ? undefined : details.changedAt('reviewNotice', found.parentId))
        ?? task.statusAt ?? task.updatedAt
      item.personAction = found.repairing || found.decision === 'running' ? undefined : found.personAction ?? suggestedAction(found.decision, task, item, board)
    }
    if (item.repairing) item.decision = 'running'
    items.set(task.id, item)
  }

  // Sparky's open questions join their task's item, so a task shows once; one about a computer stands alone.
  const open = messages.filter(message => message.to === 'person' && message.ok !== true).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
  for (const message of open) {
    const task = message.taskId === undefined ? undefined : board.find(each => each.id === message.taskId)
    if (message.taskId !== undefined && (task === undefined || task.status === 'Done' || wasMerged(task))) continue
    if (task !== undefined && (items.get(task.id)?.reason === APPROVED_FOR_MERGE || personApprovalLine(task) !== undefined)) continue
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
        ...(details && { since: message.ts, causeCode: message.action?.kind ?? noticeKind(message), repairing: false, personAction: message.action?.label ?? 'Open the Sparky notice and follow its request.' }),
      })
      continue
    }
    item.messages = [...(item.messages ?? []), asked]
    if (parentId !== undefined) item.parentId ??= parentId
    if (details !== undefined && item.messages.length === 1) {
      item.personAction = message.action?.label ?? item.personAction ?? 'Open the Sparky notice and follow its request.'
      item.since ??= message.ts
      item.causeCode ??= message.action?.kind ?? noticeKind(message)
      item.repairing = false
    }
    // What runs by itself is not a question: once Sparky asks, the person's answer is what moves it.
    if (item.decision === 'running') {
      item.decision = questionGroup(message)
      item.reason = headline
    }
  }

  const taskIds = new Set(tasks.map(task => task.id))
  const groupedItems = [...items.values()].filter(item => item.taskId === undefined || taskIds.has(item.taskId))
  if (input.mergeStall !== undefined) groupedItems.push({
    decision: 'decide', name: 'Merge turn stalled', reason: input.mergeStall.text,
    since: input.mergeStall.since, personAction: 'Check the project merge turn.',
  })
  const groups: StatusGroup[] = DECISIONS.flatMap(decision => {
    const all = groupedItems.filter(item => item.decision === decision)
      .map(({ decision: _decision, ...item }) => item).sort(byCode)
    return all.length === 0 ? [] : [{ decision, label: DECISION_LABELS[decision], items: details?.complete ? all : all.slice(0, MOST_ITEMS), more: details?.complete ? 0 : Math.max(0, all.length - MOST_ITEMS) }]
  })
  const counts: Record<TaskStatus, number> = { Done: 0, Review: 0, 'In progress': 0, Backlog: 0 }
  for (const task of board) counts[task.status]++
  const runs = new Map(running.map(item => [item.taskId, item]))
  const openTasks = board.filter(task => task.status !== 'Done' && !wasMerged(task)).sort(byCode).map(task => {
    const item = items.get(task.id)
    const run = runs.get(task.id)
    const activity = item?.activity
    const merger = activity?.phase === 'merge' && ownerMergeLine(project, task) === undefined ? project.merger : undefined
    const agentId = merger?.agentId ?? task.agentId
    const agent = activity?.agent ?? run?.agent ?? (agentId === undefined ? undefined : input.agentName(agentId, merger?.nodeId ?? task.ownerNode))
      ?? merger?.name ?? (merger === undefined ? task.agentName : undefined) ?? (agentId === undefined ? 'Unassigned' : 'Agent name unavailable')
    const computer = activity?.computer ?? run?.computer ?? details?.computers.get(task.ownerNode ?? '') ?? task.ownerName
      ?? (task.ownerNode !== undefined ? 'Computer unknown' : agentId === undefined ? 'No computer assigned' : input.here)
    const reason = item?.reason ?? builderWait(task)
      ?? (run?.state === 'queued' ? 'Queued' : run?.activity ?? task.status)
    const pr = task.pr ?? task.mergeRequest?.pr
    return { taskId: task.id, ...(task.code === undefined ? {} : { code: task.code }), name: task.name, reason, ...(pr === undefined ? {} : { pr }), agent, computer: shortNodeName(computer) }
  })
  const summary: NonNullable<SparkyStatus['summary']> = {
    counts, doneLastDay: board.filter(task => {
      const done = task.statusAt ?? mergedAt(task)
      return task.status === 'Done' && done > now - DAY_MS && done <= now
    }).length,
    mergedCount: allMerged.filter(item => item.at > since).length,
    ...(input.since === undefined ? {} : { since: input.since }),
    needsYou: groupedItems.filter(item => item.decision !== 'running').sort(byCode)
      .map(item => item.taskId === undefined ? item.reason : item.code ?? item.name),
    open: openTasks, freeComputers: input.freeComputers ?? [],
  }
  return forDesk({ at: now, merged, running, groups, summary }, input.groups)
}

function suggestedAction(decision: Decision, task: Task, item: StatusItem, board: readonly Task[]): string {
  const action = actionsFor(decision).find(action => canDo(action, task, item, board))
  return action === undefined ? 'Open the task card and address the reason shown there.' : ACTION_LABELS[action] + ' from the task card.'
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

/** The status lines shared by the clickable card and Sparky's answer. */
export function statusLines(status: SparkyStatus) {
  const { summary } = status
  if (summary === undefined) return undefined
  const { counts, doneLastDay, mergedCount, needsYou, open, freeComputers } = summary
  const recent = status.merged.filter(item => item.at > (summary.since ?? status.at - DAY_MS)).slice(0, 3)
  const period = summary.since === undefined ? 'in the last 24 hours' : 'since the last status'
  const computers = [
    ...(status.computers ?? []).filter(computer => computer.state === 'offline').map(computer => `${computer.name} is offline`),
    ...freeComputers.map(name => `${name} can take more work`),
  ]
  return {
    counts: `Done ${counts.Done} (${doneLastDay} in the last 24 hours) · Review ${counts.Review} · In progress ${counts['In progress']} · Backlog ${counts.Backlog}`,
    idle: status.idleReason === undefined || status.waitingGroups === undefined ? undefined
      : builderIdleText({ idleReason: status.idleReason, waitingGroups: status.waitingGroups }),
    needs: needsYou.length === 0 ? 'Nothing needs you now' : `Needs you: ${needsYou.map(cut).join(', ')}`,
    tasks: open.map(item => `${cut(label(item))} · ${isBuilderWait(item.reason) ? item.reason : cut(item.reason)} · ${cut(item.agent)} · ${cut(item.computer)}${pullOf(item.pr)}`),
    merged: `Merged ${period}: ${mergedCount}`,
    recent,
    computers: computers.length === 0 ? '' : `Computers: ${computers.map(cut).join(', ')}`,
  }
}

export function statusText(status: SparkyStatus): string {
  const lines = statusLines(status)
  if (lines === undefined) return [status.localUpdate, status.mainThreadWarning].filter(Boolean).join('\n')
  const latest = lines.recent.map(item => `${cut(label(item))}${pullOf(item.pr)}`).join(', ')
  return [lines.counts, lines.needs, lines.idle, ...lines.tasks, lines.merged + (latest === '' ? '' : `. Latest: ${latest}`), lines.computers,
    status.localUpdate, status.mainThreadWarning]
    .filter(Boolean).join('\n')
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
