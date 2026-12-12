import { NO_ACCESS_REVIEWER } from './setup'
import { identityLabel } from './model'
import { BLOCKED_PROOF_NOTICE, CHECKS_OUTSIDE_TEST, commitSecretDetails, isReviewAfterMain, mergeAgainTries, MERGE_CARD_CONFLICT, noticeLine, personApprovalLine, PERSON_STOPPED, REVIEW_AGAIN, reviewExit } from './review-exits'
import type { Bot, Org, Project, ReviewRecord, Task, TaskNote, TaskReview } from './contract'
import { missingCaptureSummary } from './proof'

export const SEND_BACK_REVIEW = 'tasks.sendBackReview'
export const REVIEW_SEND_BACK_RECEIPT = 'tasks.reviewSendBackReceipt'
export const REVIEW_AGAIN_EXACT = 'tasks.reviewAgainExact'
export const REVIEW_AGAIN_RECEIPT = 'tasks.reviewAgainReceipt'
export const REQUEST_REVIEW_AGAIN = 'tasks.requestReviewAgain'
export const PENDING_REVIEW_AGAIN = 'tasks.pendingReviewAgain'
export const RECOVER_REVIEW_AGAIN = 'tasks.recoverReviewAgain'
export const DISCARD_REVIEW_AGAIN = 'tasks.discardReviewAgain'
export const REVIEW_AGAIN_CHANGED = 'This review changed. Refresh the task before requesting another review.'
export const REVIEW_AGAIN_CLIENT_UPDATE = 'Update Runtime on the computer where you opened this review, then refresh the task.'
export const REVIEW_AGAIN_REVISION_PREFIX = 'review-again-v2:'

export interface ReviewAgainReceipt {
  status: 'requested'
  at: number
}

export interface PendingReviewAgain {
  requestId: string
  openedAt: number
  delivery?: string
}

export type ReviewAgainLookup = ReviewAgainReceipt | { status: 'not-recorded' }

export interface ReviewNoteReceipt {
  status: 'recorded'
  noteId: string
  at: number
}
export type ReviewSendBackReceipt = ReviewNoteReceipt

export const APPROVE_FOLDER_DELIVERY = 'tasks.approveFolderDelivery'

export function savedFolderDelivery(task: Task | undefined): import('./folder-delivery').FolderDelivery | undefined {
  const latest = task?.folderDeliveries?.at(-1)
  return task?.status === 'Review' && latest?.copiedOn !== undefined && latest.runId === task.attempt?.runId ? latest : undefined
}

export function folderDeliveryApprovalRevision(task: Task | undefined): string | undefined {
  const latest = savedFolderDelivery(task)
  return task !== undefined && latest !== undefined ? JSON.stringify([reviewDeliveryRevision(task), latest.files]) : undefined
}

/** Identifies the delivery on both computers using only shared board fields. */
export function reviewDeliveryRevision(task: Task): string {
  return JSON.stringify([
    task.id, task.ownerNode, task.status, task.statusAt, task.attempt?.runId, task.reviewTree,
    task.editedAt, task.supportDeliveries?.at(-1)?.revision, task.approvedHead,
    task.mergeRequest?.id, task.mergeRequest?.head, task.mergeRequest?.state,
    task.notes?.findLast(note => note.kind === 'send-back')?.id,
  ])
}

/** Shared board data for the delivery and round that the person chose to restart. */
export function reviewAgainRevisionData(task: Task): string {
  const last = task.reviews?.at(-1)
  const support = task.supportDeliveries?.at(-1)
  const folder = task.folderDeliveries?.at(-1)
  return JSON.stringify([task.projectId, task.ownerCounter ?? 0, reviewDeliveryRevision(task), task.updatedAt, task.result,
    support && [support.revision, support.summary],
    folder && [folder.runId, folder.attempt, folder.copiedOn, folder.omitted,
      folder.files.map(file => [file.path, file.size, file.sha256, file.stored === true])],
    task.reviewAttempt, task.reviewRounds, task.reviewRoundLimit, task.reviewedAt,
    last?.id, last?.state, last?.finishedAt])
}

export async function reviewAgainRevision(task: Task): Promise<string> {
  const bytes = new TextEncoder().encode(reviewAgainRevisionData(task))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return REVIEW_AGAIN_REVISION_PREFIX + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function reviewDeliveryLabel(task: Task): string | undefined {
  const delivery = task.supportDeliveries?.at(-1)
  if (delivery !== undefined) return 'Delivery ' + delivery.revision
  if (task.attempt !== undefined) return 'Attempt ' + task.attempt.runNumber
}

export function isPersonTaskNote(note: Pick<TaskNote, 'author'>): boolean {
  return /^(?:computer:[^/]+\/)?person:/.test(note.author)
}

export function legacyPersonSendBack(task: Pick<Task, 'notes' | 'feedback' | 'feedbackBy' | 'updatedAt'>): TaskNote | undefined {
  if (task.feedbackBy !== 'person' || !task.feedback?.trim()
    || task.notes?.some(note => note.kind === 'send-back' && note.text === task.feedback)) return undefined
  return { id: 'legacy-person-send-back', text: task.feedback, author: 'person:window', at: task.updatedAt, state: 'recorded', kind: 'send-back' }
}

export function taskReviewNotes(task: Pick<Task, 'notes' | 'feedback' | 'feedbackBy' | 'updatedAt'>): TaskNote[] {
  const legacy = legacyPersonSendBack(task)
  return [...(task.notes ?? []), ...(legacy === undefined ? [] : [legacy])]
    .reverse().sort((a, b) => b.at - a.at)
}

/** Conservative chars: the review prompt may use half the window's tokens, counted at two chars per token so dense
 * code and escaped JSON still fit; the other half stays for the reply. Every other turn counts four chars per token
 * (context-budget.ts). One char per token held a 65,536-token reviewer to a quarter of that, so a small task's diff
 * was too large for every reviewer on the built-in model. */
export function diffBudget(contextWindow?: number, fallback = 30_000): number {
  return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow) : fallback
}

export const REVIEW_ROUND_CAP = 3
export const MAX_REVIEW_ROUND_LIMIT = 50
export function isReviewRoundLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_REVIEW_ROUND_LIMIT
}
export const REVIEW_DIFF_LIMIT = diffBudget()
export const DEFAULT_MERGE_MAX_LINES = 600
export const MAX_MERGE_MAX_LINES = 5_000

/** Character length of the raw Git patch used for the automatic merge limit. */
export const diffCharacters = (diff: string): number => diff.length

export const DEFAULT_CHECK_MINUTES = 10
export const MIN_CHECK_MINUTES = 5
export const MAX_CHECK_MINUTES = 60

export function isCheckMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CHECK_MINUTES && value <= MAX_CHECK_MINUTES
}

export const DEFAULT_MERGE_MAX_DIFF = 60_000
export const MIN_MERGE_MAX_DIFF = 1_000
/** The most characters the app merges by itself after a reviewer's approval. This ceiling is never a setting. */
export const MAX_MERGE_MAX_DIFF = 200_000

export function isMergeMaxDiff(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_MERGE_MAX_DIFF && value <= MAX_MERGE_MAX_DIFF
}

type ReviewProject = Pick<Project, 'orgId' | 'sharedBusiness'>
type ReviewOrg = Pick<Org, 'id' | 'name'>

export function reviewBusiness(project: ReviewProject, orgs: readonly ReviewOrg[]): string | undefined {
  return (project.sharedBusiness ?? orgs.find(org => org.id === project.orgId)?.name)?.trim().toLowerCase()
}

export function matchesReviewerBusiness(agent: Pick<Bot, 'orgId'>, business: string | undefined, orgs: readonly ReviewOrg[]): boolean {
  return agent.orgId === undefined || orgs.find(org => org.id === agent.orgId)?.name.trim().toLowerCase() === business
}

export function localReviewerBusiness(business: string | undefined, orgs: readonly ReviewOrg[]): string | undefined {
  return orgs.find(org => org.name.trim().toLowerCase() === business)?.id
}

/** Availability failures are temporary, including notices saved by older versions. */
export function waitingForReviewer(notice: string | undefined): boolean {
  return notice !== undefined && (notice === NO_ACCESS_REVIEWER
    || notice.startsWith('No reachable reviewer other than the author.')
    || notice.startsWith('Available reviewers cannot guarantee a review without commands or writes.'))
}

/**
 * Shared wording for the review card; person projects retain their original line.
 * @param sparky - whether Sparky moves stuck work in this project; when it does not, or has used its two tries on
 *   this task, the line asks the person instead of promising a retry.
 */
export function reviewCardLine(mode: Project['review'], task: Task, pending?: TaskReview, sparky = true, today?: number, roundLimit = REVIEW_ROUND_CAP): string {
  if (task.reviewNotice !== undefined && commitSecretDetails(task.reviewNotice) !== undefined) return noticeLine(task.reviewNotice, sparky, task.repair, undefined, today)
  if (task.reviewNotice?.startsWith(BLOCKED_PROOF_NOTICE)) return task.reviewNotice
  if (isReviewAfterMain(task.reviewNotice)) return task.reviewNotice
  if (task.mergeRequest?.reason === MERGE_CARD_CONFLICT) {
    const conflict = manualMergeLine(task, sparky, today)
    if (conflict !== undefined) return conflict
  }
  const approval = personApprovalLine(task)
  if (approval !== undefined) return approval
  if (task.reviewNotice === PERSON_STOPPED || task.reviewNotice?.startsWith('Review stopped.')) return noticeLine(task.reviewNotice)
  if (mode === 'person') return task.result !== undefined ? 'Ready for your review' : ''
  if (task.reviewNotice === REVIEW_AGAIN) return 'Edited · a new review follows'
  if (task.reviewRetry !== undefined && pending !== undefined) return `Review attempt ${task.reviewRetry.attempts} of 3`
  if (task.reviewNotice === NO_ACCESS_REVIEWER) return task.reviewNotice
  if (waitingForReviewer(task.reviewNotice)) return 'Waiting for a reviewer'
  // The cause in plain words and what happens next, never the notice as the code wrote it.
  if (task.reviewNotice !== undefined) return noticeLine(task.reviewNotice, sparky, task.repair, mergeAgainTries(task), today)
  if (task.reviewedBy !== undefined) return `Reviewed by ${task.reviewedBy} on ${task.reviewedOn ?? 'a computer'} · ${identityLabel(task.reviews?.find(review => review.state === 'approved' && review.finishedAt === task.reviewedAt)?.observedRuntime)}`
  const limit = task.reviewRoundLimit ?? roundLimit
  if (pending !== undefined) return `${pending.agentName} is ${pending.state === 'queued' ? 'queued to review' : 'reviewing'}, round ${Math.min(pending.round, limit)} of ${limit}`
  return task.reviewNotice ?? 'Waiting for you'
}

/** Count unified diff headers and changed lines, excluding file headers. */
export function diffSize(diff: string): string {
  const lines = diff.split('\n')
  const files = lines.filter(line => line.startsWith('diff --git ')).length
  const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length
  const removed = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length
  return `${files} ${files === 1 ? 'file' : 'files'}, +${added}/-${removed} ${added + removed === 1 ? 'line' : 'lines'}`
}

/**
 * Review runtimes supply either a tools-disabled turn or a read-only folder sandbox.
 * Gemini CLI plan mode can write plan files, so it cannot enforce the review contract.
 */
export const supportsReview = (runtime: string): boolean => ['builtin', 'free', 'ollama', 'claude-code', 'grok', 'codex'].includes(runtime)

/**
 * What the form of an agent says when its role is reviewer and what it runs on cannot review: the choice is the
 * person's, and its cost is said where it is made, since afterwards every finished task would only wait.
 * @param label - the name of what it runs on, as the form shows it.
 * @returns the sentences, or nothing when the agent is no reviewer or can review.
 */
export function reviewerModelWarning(role: string, runtime: string, label: string): string | undefined {
  if (role.trim().toLowerCase() !== 'reviewer' || supportsReview(runtime)) return undefined
  return `${label} cannot review. A review runs with no commands and no file writes, which ${label} cannot promise. With this choice, finished tasks wait until a reviewer agent that can review takes them, or until you open each one and review it yourself.`
}

/** Review turn deadlines by runtime, in milliseconds. */
export const REVIEW_TIMEOUTS: Readonly<Record<string, number>> = { grok: 300_000, 'claude-code': 300_000, default: 120_000 }

export function reviewTimeout(runtime: string, changedLines = 0): number {
  return Math.min(900_000, (REVIEW_TIMEOUTS[runtime] ?? REVIEW_TIMEOUTS.default!) + Math.ceil(Math.max(0, changedLines - 60) / 40) * 60_000)
}

export const REVIEW_HISTORY_MS = 86_400_000

/** What the shared review records of the last day say about one reviewer. */
export interface ReviewerHistory {
  /** Median and 90th percentile of the time its reviews took, in ms; absent with fewer than three reviews. */
  median?: number
  p90?: number
  samples: number
  /** Its last two reviews both ran out of time. */
  failing: boolean
}

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!

/**
 * How one reviewer did in the last day, from the shared review records.
 * @param records - review records of the project.
 * @param nodeId - the reviewer's computer.
 * @param agentId - the reviewer.
 * @param now - the time, in ms.
 */
export function reviewerHistory(records: readonly Pick<ReviewRecord, 'nodeId' | 'agentId' | 'state' | 'note' | 'startedAt' | 'finishedAt'>[], nodeId: string, agentId: string, now = Date.now()): ReviewerHistory {
  const done = records
    .filter(r => r.nodeId === nodeId && r.agentId === agentId && r.finishedAt !== undefined && now - r.finishedAt <= REVIEW_HISTORY_MS
      && (r.state === 'approved' || r.state === 'sent back' || r.state === 'asked the person' || (r.state === 'failed' && /timed out|before the deadline/i.test(r.note))))
    .sort((a, b) => a.finishedAt! - b.finishedAt!)
  // A review that ran out of time took at least its deadline, so it counts with that time.
  const times = done.filter(r => r.startedAt !== undefined).map(r => Math.max(0, r.finishedAt! - r.startedAt!)).sort((a, b) => a - b)
  const last = done.slice(-2)
  const failing = last.length === 2 && last.every(r => r.state === 'failed')
  return times.length < 3 ? { samples: times.length, failing } : { median: percentile(times, 0.5), p90: percentile(times, 0.9), samples: times.length, failing }
}

/** Expected wait for a new review: the reviewer's median time, for each review queued ahead and once for itself. */
export function expectedWait(history: ReviewerHistory, runtime: string, queued: number): number {
  return (history.median ?? (REVIEW_TIMEOUTS[runtime] ?? REVIEW_TIMEOUTS.default!) / 2) * (queued + 1)
}

/** A review's deadline from the reviewer's own 90th percentile plus headroom, within 5 to 15 minutes; the table value without history. */
export function reviewDeadline(history: ReviewerHistory, runtime: string, changedLines = 0): number {
  if (history.p90 === undefined) return reviewTimeout(runtime, changedLines)
  return Math.min(900_000, Math.max(300_000, Math.ceil(history.p90 * 1.25 + 60_000)))
}

/** Added and removed lines, excluding unified diff file headers. */
export function changedLineCount(diff: string): number {
  return diff.split('\n').filter(line => (line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))).length
}

/** The same refusal line on the board, in the dialog and in project chat. */
export function manualMergeLine(task: Pick<Task, 'mergeRequest' | 'reviewNotice' | 'repair' | 'dispatchState' | 'approvalBy' | 'conflictCardRepair'>, sparky = true, today?: number): string | undefined {
  const card = task.mergeRequest
  const closedConflictCard = card?.reason === MERGE_CARD_CONFLICT && task.dispatchState !== 'awaiting_merge'
    && (task.approvalBy === 'person' || task.conflictCardRepair !== undefined)
  // These handoffs do not spend a stuck-work repair try.
  if (card?.state === 'blocked' && card.reason === MERGE_CARD_CONFLICT
    && task.dispatchState === 'awaiting_merge' && task.approvalBy === 'person' && sparky) {
    return 'Its pull request conflicts with main. Sparky brings in main, then sends any conflicts to its builder.'
  }
  const line = card?.state === 'blocked' && !closedConflictCard ? card.reason : task.reviewNotice
  return line?.startsWith('Needs a manual merge on GitHub:') ? (reviewExit(line).reason === 'the pull request has conflicts' ? noticeLine(line, sparky, task.repair, undefined, today) : line) : undefined
}

/**
 * The one line a finished card shows: that it was merged, its pull request and who merged it. A task finished
 * without a pull request (done by hand, or through its parts) shows nothing: the column already says Done.
 */
export function doneLine(task: Pick<Task, 'pr' | 'mergeRequest' | 'reviewNotice'>): string | undefined {
  const number = task.pr === undefined ? undefined : /\/pull\/(\d+)/.exec(task.pr)?.[1]
  const by = task.mergeRequest?.mergedBy ?? (task.reviewNotice !== undefined && /^Merged by /.test(task.reviewNotice) ? task.reviewNotice : undefined)
  if (number === undefined && by === undefined) return undefined
  return ['Merged', number === undefined ? undefined : `PR #${number}`, by === undefined ? undefined : by.replace(/^Merged /, '')].filter(part => part !== undefined).join(' · ')
}

/** What the top of an open task says about where it stands. */
export interface TaskSummaryView {
  /** One sentence: merged and by whom, why it stopped and what happens next, or who reviews it. */
  line: string
  /** How its checks went, such as "All 3 checks passed"; none when it has no checks. */
  checks?: string
  missingCaptures?: string
  failed: boolean
}

/**
 * The summary an open task shows first, for a task in Review or Done: where it stands and how its checks went.
 * @returns undefined for a task that has nothing to report yet (Backlog, In progress).
 */
export function taskSummary(task: Pick<Task, 'status' | 'pr' | 'mergeRequest' | 'reviewNotice' | 'reviewedBy' | 'reviewedOn' | 'repair' | 'proof' | 'dispatchState'>, sparky = true, today?: number): TaskSummaryView | undefined {
  if (task.status !== 'Review' && task.status !== 'Done') return undefined
  const checks = (task.proof ?? []).filter(line => line.command !== undefined && !line.captureToolFailure)
  const missingCaptures = missingCaptureSummary(task.proof)
  const stopped = checks.find(line => line.timedOut)
  const failed = checks.filter(line => line.status !== 'passed' && !line.timedOut).length
  const line = task.status === 'Done' ? doneLine(task) ?? 'Done.'
    : task.mergeRequest?.state === 'blocked' && task.mergeRequest.reason.startsWith(CHECKS_OUTSIDE_TEST) ? task.mergeRequest.reason
    : personApprovalLine(task) ?? (task.dispatchState === 'awaiting_merge' && (task.reviewNotice === undefined || /^Merged/.test(task.reviewNotice)) ? 'Approved. Waiting for its merge.'
    : task.reviewNotice !== undefined ? noticeLine(task.reviewNotice, sparky, task.repair, mergeAgainTries(task), today)
    : task.reviewedBy !== undefined ? `Approved by ${task.reviewedBy}${task.reviewedOn === undefined ? '' : ` on ${task.reviewedOn}`}.`
    : 'Waiting for its review.')
  return {
    line, failed: failed > 0,
    ...(missingCaptures ? { missingCaptures } : {}),
    ...(stopped && failed === 0 ? { checks: stopped.note } : checks.length === 0 ? {} : { checks: failed > 0 ? `${failed} of ${checks.length} ${checks.length === 1 ? 'check' : 'checks'} failed` : `${checks.length === 1 ? 'Its check' : `All ${checks.length} checks`} passed` }),
  }
}

type ReviewAgainTask = Pick<Task, 'status' | 'statusAt' | 'dispatchState' | 'reviewNotice' | 'reviewAttempt' | 'reviews' | 'mergeRequest'> & Partial<Pick<Task, 'updatedAt' | 'editedAt' | 'reviewedAt'>>

export function editedSinceReview(task: Pick<ReviewAgainTask, 'status' | 'statusAt' | 'editedAt' | 'reviewedAt' | 'reviews'>): boolean {
  if (task.status !== 'Review' || task.editedAt === undefined || task.editedAt < (task.statusAt ?? 0)) return false
  const lastReview = (task.reviews ?? []).reduce((latest, review) => Math.max(latest, review.finishedAt ?? 0), task.reviewedAt ?? 0)
  return task.editedAt > lastReview
}

/** When a review can be requested again. Zero means it can be requested immediately. */
export function reviewAgainAt(task: ReviewAgainTask): number | undefined {
  if (task.status !== 'Review' || task.dispatchState === 'awaiting_merge' || task.mergeRequest?.state === 'merged') return undefined
  if (personApprovalLine(task) !== undefined || /^(Merged|Already merged)/.test(task.reviewNotice ?? '') || manualMergeLine(task) !== undefined) return undefined
  if (task.reviews?.some(review => review.state === 'queued' || review.state === 'reviewing')) return undefined

  if (task.reviewAttempt !== undefined) {
    const attempt = task.reviews?.find(review => review.id === task.reviewAttempt)
    return attempt?.state === 'failed' || attempt?.finishedAt !== undefined ? 0 : undefined
  }
  if (task.reviewNotice !== undefined || editedSinceReview(task)) return 0

  const idleSince = (task.reviews ?? []).reduce((since, review) =>
    Math.max(since, review.finishedAt ?? review.createdAt), task.statusAt ?? task.updatedAt ?? -Infinity)
  return Number.isFinite(idleSince) ? idleSince + 5 * 60_000 : undefined
}

export function canReviewAgain(task: ReviewAgainTask, now = Date.now()): boolean {
  const at = reviewAgainAt(task)
  return at !== undefined && now >= at
}

export function sensitiveMergeApproval(task: Pick<Task, 'mergeRequest' | 'approvedHead' | 'pr' | 'dispatchState'>): { path: string; request: string } | undefined {
  const card = task.mergeRequest
  if (task.dispatchState !== 'awaiting_merge' || card?.state !== 'blocked' || card.head !== task.approvedHead || card.pr !== task.pr) return undefined
  const path = /^Needs a manual merge on GitHub: changes (.+) \(a sensitive path\)$/.exec(card.reason)?.[1]
  return path === undefined ? undefined : { path, request: 'sensitive:' + card.id + ':' + path }
}
