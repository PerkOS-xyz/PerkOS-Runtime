import type { ReviewDecision, Task, TaskRepair, TaskReview } from './contract'

export const INVALID_REVIEW_VERDICT = 'Reviewer returned an invalid verdict.'
export const BUILDER_STOPPED = 'The builder stopped: '
export const FILE_SCOPE_NOTICE = 'File scope needs your decision. '

export function invalidReviewerVerdict(review: Pick<TaskReview, 'state' | 'note' | 'decision'>): boolean {
  return (review.state === 'failed' && review.note.startsWith(INVALID_REVIEW_VERDICT))
    || (review.state === 'asked the person' && review.decision === undefined && !review.note.startsWith(BUILDER_STOPPED))
}

/** The decisions only a person makes, as a reviewer names them on its DECISION line and as the person reads them. */
export const REVIEW_DECISIONS: Readonly<Record<ReviewDecision, string>> = {
  money: 'spending money',
  security: 'security',
  direction: 'product direction',
  data: 'deleting data',
  scope: 'file scope',
}

/** @returns whether a value names one of the person's decisions. */
export function isReviewDecision(value: unknown): value is ReviewDecision {
  return typeof value === 'string' && Object.hasOwn(REVIEW_DECISIONS, value)
}

/** How the notice of a task whose reviewer asks the person to decide starts. */
export const ASKS_TO_DECIDE = 'The reviewer asks you to decide'

/** @returns the notice of a task whose reviewer asks the person to decide. */
export function decideNotice(decision: ReviewDecision, note: string): string {
  return `${ASKS_TO_DECIDE} (${REVIEW_DECISIONS[decision]}): ${note}`
}

/**
 * Every notice a task in Review can show, and its way out. Sparky reads this
 * table to move stuck work on its own; a notice that matches nothing goes to
 * the person, and a test fails when the code writes a notice missing here.
 */

/** What moves a task out of a notice. */
export type ReviewExitKind =
  /** The cause passes: review the task again with fresh attempts. */
  | 'retry'
  /** The reviewer could not judge it: review again with someone else first. */
  | 'another reviewer'
  | 'local reviewer'
  /** The builder must change the work: send it back with the reason. */
  | 'send back'
  /** Only the person can decide or act. */
  | 'person'
  /** Nothing is stuck. */
  | 'none'

export interface ReviewExit {
  kind: ReviewExitKind
  /** A short, stable name for the cause, used in signatures and on the card. */
  reason: string
  /** For a send back: what the builder is asked to do. */
  note?: string
  /** Delay before repair acts; defaults to 15 minutes. */
  waitMs?: number
}

interface Rule extends ReviewExit { match: RegExp }

/** What a builder is asked when the latest main conflicts with its branch; never "rebase", which agents did by copying files. */
export function mergeMainNote(files: readonly string[] = []): string {
  return `Merge the latest main into this branch yourself: run \`git fetch origin main\` and \`git merge origin/main\` in this folder, resolve the conflicts${files.length === 0 ? '' : ` in ${files.join(', ')}`} without changing behavior, run the tests, and commit the merge. Do not copy files from main and do not leave changes uncommitted.`
}

export const REPAIR_PER_TASK = 2
export const REPAIR_PER_DAY = 20

/** Repairs made across the project board in the last 24 hours. */
export function repairsToday(tasks: readonly Pick<Task, 'repair'>[], now: number): number {
  return tasks.reduce((sum, task) => sum + (task.repair?.times.filter(at => now - at < 24 * 60 * 60_000).length ?? 0), 0)
}

/** Whether automatic repair has tries left for this task. */
export function canRepairTask(sparky = true, repair?: Pick<TaskRepair, 'count'>, today = 0): boolean {
  return sparky && (repair?.count ?? 0) < REPAIR_PER_TASK && today < REPAIR_PER_DAY
}

/** The most times one approval is merged again by itself. */
export const MERGE_AGAIN_TRIES = 4
const MERGE_AGAIN_MS = 2 * 60_000
const MERGE_AGAIN_WAITS_MS = [15, 30, 60].map(minutes => minutes * 60_000)
/** A merge notice older than this, with no merge under way on this computer, was cut short by a restart. */
export const MERGE_RUNNING_MS = MERGE_AGAIN_MS
export const PERSON_APPROVED = 'Approved by the person.'
export const PERSON_SENT_BACK = 'Sent back by the person.'
export const PERSON_STOPPED = 'Stopped by the person.'
export const OPENING_APPROVED_PR = 'You approved it. Opening the pull request.'
export const WAITING_FOR_APPROVED_MERGE = 'You approved it. Waiting for its merge turn.'

export function personApprovalLine(task: Pick<Task, 'reviewNotice' | 'dispatchState'>): string | undefined {
  if (task.dispatchState === 'awaiting_merge' && (task.reviewNotice === PERSON_APPROVED || task.reviewNotice === 'Person decided.')) return WAITING_FOR_APPROVED_MERGE
  if (task.reviewNotice === PERSON_APPROVED) return OPENING_APPROVED_PR
  return undefined
}

export const APPROVE_AFTER_MAIN = 'Main was merged in. The change itself is the same. Approve it again to merge.'
export const REVIEW_AFTER_MAIN = 'The task’s changes could not be verified as unchanged after bringing in main. Review it again.'
export const CHANGED_AFTER_MAIN = 'Bringing in main changed the task’s diff. The task needs a fresh review.'
export const isReviewAfterMain = (notice: string | undefined): notice is typeof APPROVE_AFTER_MAIN | typeof REVIEW_AFTER_MAIN | typeof CHANGED_AFTER_MAIN =>
  notice === APPROVE_AFTER_MAIN || notice === REVIEW_AFTER_MAIN || notice === CHANGED_AFTER_MAIN
export const MERGE_CARD_CONFLICT = 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch'
export const MERGE_CHECK_TIMEOUT = /^Merge checks(?: without this change)?: Stopped after \d+ minutes \(/
export const CHECKS_WITHOUT_CHANGE = 'Checks fail without this change:'
export const BASE_PROBE_MS = 10 * 60_000
const BASE_HOUR_MS = 60 * 60_000

/** 10, 30 and 60 minutes from the first failure, then on each hour. */
export function baseCheckDue(since: number, at: number): number {
  const elapsed = at - since
  return since + ([BASE_PROBE_MS, 3 * BASE_PROBE_MS].find(wait => elapsed < wait)
    ?? (Math.floor(elapsed / BASE_HOUR_MS) + 1) * BASE_HOUR_MS)
}
export const CHECKS_OUTSIDE_TEST = 'Checks failed outside any test:'
export const UNTOUCHED_FAILURES = /^Merge checks failed in tests this task did not change:/
export const UNTOUCHED_FAILURES_STOP = 'Merge checks keep failing in tests this task did not change:'
export const UNTOUCHED_REGRESSION = 'This change breaks tests it did not edit'
export const MERGE_BASE_MOVED = 'Main moved while merging. Checking again.'
export const MERGE_BASE_REWRITTEN = 'The destination branch history changed. Review the pull request and merge again.'
export const MERGE_BASE_MOVED_STOP = 'Main moved during five merge attempts.'
export const MERGE_BASE_MOVED_BLOCK = `Waiting for you: ${MERGE_BASE_MOVED_STOP}`

export function isMergeBaseMoveLimit(notice: string | undefined): boolean {
  return notice === MERGE_BASE_MOVED_STOP || notice === MERGE_BASE_MOVED_BLOCK
}

/** GitHub's merge response, including the wrapper stored by older versions. */
export function isMergeBaseMoved(reason: string | undefined): boolean {
  return /^(?:Waiting for you: )?(?:GitHub could not merge pull request: )?(?:gh: )?(?:the )?(?:base branch was modified|head branch (?:is|was) out of date|head branch (?:is|was) not up[ -]to[ -]date)(?=$|[.!\s])/i.test(reason ?? '')
}

export const MERGE_TURN_WAITING = 'Waiting for the project merge turn'
export const MERGE_TURN_COOLING = MERGE_TURN_WAITING + ' while a computer cools.'
export const MERGE_TURN_MEMORY = MERGE_TURN_WAITING + ' while memory pressure passes.'
export const MERGE_TURN_LOW_DISK = MERGE_TURN_WAITING + ' due to low disk space.'
export const MERGE_TURN_WAIT_MINUTES = 5
export const MERGE_TURN_RETRY_MS = 2 * 60_000
export const MERGE_TURN_TIMED_OUT = `The project merge turn did not open within ${MERGE_TURN_WAIT_MINUTES} minutes, so the merge will try again after ${MERGE_TURN_RETRY_MS / 60_000} minutes.`

export const MERGE_TURN_RESTART = 'The merge checks will try again.'
export const MERGE_TURN_OVERRUN = 'Merge checks on '
export const GITHUB_MERGE_RETRY = "GitHub's limit for this account is used up; the merge tries again at "

export function isGithubMergeRetry(notice: string | undefined): boolean {
  return notice?.startsWith(GITHUB_MERGE_RETRY) === true
}

export function isMergeTurnOverrun(notice: string | undefined): boolean {
  return notice?.startsWith(MERGE_TURN_OVERRUN) === true && notice.includes(' exceeded the project merge turn limit')
}

export const MERGE_TURN_OVERRUN_LIMIT = 3
export const MERGE_TURN_STOP = 'Merge checks take longer than the project allows on '
export const MERGE_TURN_STOP_ACTION = 'Raise the check time in Project settings or move the task to another computer.'

export function isMergeTurnRetry(notice: string | undefined): boolean {
  return notice === MERGE_TURN_TIMED_OUT || notice === MERGE_TURN_RESTART
    || isMergeTurnOverrun(notice)
}

const MERGE_TURN_WAIT_NOTICE = new RegExp(`^${MERGE_TURN_WAITING}(?: |\\.$|$)`)
export function isMergeTurnWaiting(notice: string | undefined): boolean {
  return MERGE_TURN_WAIT_NOTICE.test(notice ?? '')
}

const MERGE_CHECKS_RUNNING = /^(Waiting for checks on |Running merge checks(?:$| together with ))/
export const MERGE_RUNNING = new RegExp(`${MERGE_CHECKS_RUNNING.source}|${MERGE_TURN_WAIT_NOTICE.source}|^Main moved (?:while merging\\. Checking again|during five merge attempts)\\.$`)
const MERGE_AGAIN_NOTICES = /^Waiting for you: (task or project|default branch) changed during checks$|^(Waiting for you: )?GitHub is still checking whether the pull request can merge$|^(Waiting for you: )?GitHub refused the merge|^Waiting for you: (git|gh|fetch|push|merge|rev-parse|diff): /
const NETWORK_RETRIES_EXHAUSTED = /^Waiting for you: .*network retries exhausted:/i
const NETWORK_RETRIES_STOPPED = /^Waiting for you: .*network still unavailable after hourly retries:/i
export const NETWORK_RETRY_MS = 60 * 60_000
export const NETWORK_RETRY_LIMIT = 2

export function isNetworkRetryNotice(notice = ''): boolean {
  return NETWORK_RETRIES_EXHAUSTED.test(notice)
}

export function stopNetworkRetry(notice: string): string {
  return notice.replace(/network retries exhausted:/i, 'Network still unavailable after hourly retries:')
}
const GITHUB_SIGN_IN_FAILED = /^Waiting for you: (?:GitHub (?:could not |refused the merge)|(?:git|gh|fetch|push|merge):).*\b(?:HTTP(?: error)?[ :]+401|returned error: 401|gh auth login|bad credentials|gh (?:is )?not (?:logged|signed) in|authentication failed)\b/i

/**
 * How long an approved task's merge waits before its owner merges it again by itself, or undefined when it does not.
 * No notice stands for an approval that was never shipped; the caller checks that nothing was shipped or is under way,
 * and that a merge notice is older than MERGE_RUNNING_MS before it counts as cut short.
 * @param tries - the merges again already made for this approval.
 */
export function mergeAgainAfter(notice: string | undefined, tries: number): number | undefined {
  if (isGithubMergeRetry(notice)) return 0
  if (isMergeTurnRetry(notice)) return MERGE_TURN_RETRY_MS
  if (isMergeTurnWaiting(notice) || isMergeBaseMoved(notice)) return 0
  if (notice && GITHUB_SIGN_IN_FAILED.test(notice)) return undefined
  if (isNetworkRetryNotice(notice)) return tries < NETWORK_RETRY_LIMIT ? NETWORK_RETRY_MS : undefined
  if (notice !== undefined && NETWORK_RETRIES_STOPPED.test(notice)) return undefined
  if (MERGE_CHECK_TIMEOUT.test(notice ?? '')) return MERGE_AGAIN_WAITS_MS[Math.min(tries, MERGE_AGAIN_WAITS_MS.length - 1)]
  if (isMergeBaseMoveLimit(notice) || UNTOUCHED_FAILURES.test(notice ?? '')) return MERGE_AGAIN_WAITS_MS[tries]
  if (tries >= MERGE_AGAIN_TRIES) return undefined
  if (notice === undefined || MERGE_AGAIN_NOTICES.test(notice)) return MERGE_AGAIN_MS
  return MERGE_RUNNING.test(notice) ? 0 : undefined
}

/** @returns the merges again made so far when the owner merges this task again by itself, or undefined for any other task. */
export function mergeAgainTries(task: Pick<Task, 'approvalBy' | 'dispatchState' | 'mergeAgain' | 'reviewNotice' | 'reviewedBy'>): number | undefined {
  const merging = task.approvalBy === 'reviewer' && task.dispatchState === 'awaiting_merge'
  const publishing = task.approvalBy === undefined && task.dispatchState === undefined && task.reviewedBy !== undefined
    && isNetworkRetryNotice(task.reviewNotice)
  if (!merging && !publishing) return undefined
  const tries = task.mergeAgain?.tries ?? 0
  return mergeAgainAfter(task.reviewNotice, tries) === undefined ? undefined : tries
}

export const REVIEW_EXIT_WAIT_MS = 15 * 60_000

const REBASE = mergeMainNote()

/** What a builder is asked when the app merged the latest main into its folder and left the conflicts there to resolve. */
export function resolveConflictsNote(files: readonly string[], approved = false): string {
  return `The app merged the latest main into this folder and stopped at conflicts in ${files.join(', ')}. Open those files and resolve every conflict marker (<<<<<<<, =======, >>>>>>>) so that both changes keep working, then run the tests.${approved ? ' Change only these files: the rest of the change is already approved, and a change anywhere else is reviewed again in full.' : ''} Do not run git and do not copy files from main: the app records the merge when you finish.`
}

export const REVIEW_AGAIN = 'Edited. A new review follows.'
export const REVIEW_UPDATE_DRAINING = 'Computer is draining for an app update.'
export const BUILD_SIZE_NOTICE = 'Waiting for you: change size before review'
export const BUILD_SIZE_RETRY_STOPPED = 'Waiting for you: the builder still declined after a size retry'
const BUILD_SIZE_MATCH = /^Waiting for you: change size before review(?:\.|$)/

export function isBuildSizeNotice(notice: string | undefined): boolean {
  return notice !== undefined && BUILD_SIZE_MATCH.test(notice)
}

/** These retries run in Work, independently of the stuck-work repair budget. */
export function isWorkRetryNotice(notice: string | undefined): boolean {
  return notice === REVIEW_UPDATE_DRAINING || isBuildSizeNotice(notice) || isNetworkRetryNotice(notice)
}
export const REVIEW_STORAGE_LIMIT = /^[\w-]+ is larger than \d+ KB\.$/
export const LARGE_REVIEW_STORAGE_NOTICE = /^diff is larger than 64 KB\. Tried \d+ reviewers on \d+ computers; none can receive it\.$/

const TEST_COMMIT_SECRET = 'Commit secret check refused changes in tests at'
const WAIT_COMMIT_SECRET = 'Waiting for you: Commit secret check refused changes at'

export function commitSecretNotice(locations: readonly string[], repairable: boolean): string {
  return `${repairable ? TEST_COMMIT_SECRET : WAIT_COMMIT_SECRET}\n${locations.join('\n')}`
}

export function commitSecretDetails(notice: string | undefined): string | undefined {
  if (notice === undefined) return undefined
  return /^(?:Commit secret check refused changes in tests at|Waiting for you: Commit secret check refused changes at)\n([\s\S]+)$/.exec(notice)?.[1]
}

export const REVIEW_EXITS: readonly Rule[] = [
  { match: /^Main moved while merging\. Checking again\.$/, kind: 'none', reason: 'main moved while merging' },
  { match: /^Main moved during five merge attempts\.$/, kind: 'none', reason: 'main moved during five merge attempts' },
  { match: /^Waiting for you: Main moved during five merge attempts\.$/, kind: 'person', reason: 'main moved during five merge attempts', waitMs: 0 },
  { match: /^Computer is draining for an app update\.$/, kind: 'retry', reason: 'the computer is updating' },
  { match: BUILD_SIZE_MATCH, kind: 'retry', reason: 'the change needs sizing before review' },
  { match: /^Waiting for you: the builder still declined after a size retry\./, kind: 'person', reason: 'the builder still declined after a size retry' },
  { match: /^Commit secret check refused changes in tests at\n/, kind: 'send back', reason: 'a test may add a secret', waitMs: 0, note: 'Remove the secret. If it is a made-up value a test needs, build it at run time. Unchanged lines are not checked.' },
  { match: NETWORK_RETRIES_STOPPED, kind: 'person', reason: 'GitHub or git still cannot connect', waitMs: 0 },
  { match: /^Waiting for you: Commit secret check refused changes at\n/, kind: 'person', reason: 'it may add a secret', waitMs: 0 },
  { match: /^Checks fail without this change:/, kind: 'none', reason: 'its checks fail without this change' },
  { match: /^Edited\. A new review follows\.$/, kind: 'none', reason: 'task text edited' },
  { match: /^(Merged by |Already merged|Merged\b)/, kind: 'none', reason: 'merged' },
  // The owner brings the latest main into an approved task itself: nobody is asked and no repair try is spent.
  { match: /^Bringing the latest main into it: it conflicts with main\.$/, kind: 'none', reason: 'the owner is bringing the latest main into it' },
  { match: /^Waiting for you: the latest main could not be brought in: /, kind: 'person', reason: 'the latest main could not be brought in' },
  { match: /^Main conflicted with it again after 3 resolutions\./, kind: 'person', reason: 'main conflicted with it again after 3 resolutions' },
  { match: MERGE_CHECKS_RUNNING, kind: 'none', reason: 'checks in progress' },
  { match: MERGE_CHECK_TIMEOUT, kind: 'none', reason: 'merge checks timed out' },
  { match: /^Merge checks failed in tests this task did not change:/, kind: 'none', reason: 'untouched tests failed' },
  { match: /^Merge checks keep failing in tests this task did not change:/, kind: 'person', reason: 'tests it did not change keep failing' },
  { match: /^(Waiting for you: )?task changed during checks$/, kind: 'person', reason: 'the task changed during merge checks', waitMs: 0 },
  { match: /^(Waiting for you: )?task branch changed during checks$/, kind: 'person', reason: 'the task branch changed during merge checks', waitMs: 0 },
  // Sparky is already on it: rethinking the task, or waiting for the person's answer.
  { match: /^Sparky is rethinking|^Sparky asked you about it/, kind: 'none', reason: 'Sparky is on it' },
  { match: /^Both reviewers ran out of time/, kind: 'person', reason: 'both reviewers ran out of time' },
  { match: /^The reviewer ran out of time twice/, kind: 'person', reason: 'the reviewer ran out of time twice' },
  { match: NETWORK_RETRIES_EXHAUSTED, kind: 'person', reason: 'GitHub or git still cannot connect', waitMs: 0 },
  { match: GITHUB_SIGN_IN_FAILED, kind: 'person', reason: 'GitHub refused the request' },
  { match: /^Multipart review failed\./, kind: 'person', reason: 'a review part could not be completed' },
  // Passing causes: the reviewer or its computer was not there, or the work moved while it looked.
  { match: /timed out|before the deadline/i, kind: 'retry', reason: 'the reviewer timed out' },
  { match: /^Review was interrupted/, kind: 'retry', reason: 'the review was interrupted' },
  { match: /^Paused by the emergency stop/, kind: 'retry', reason: 'the emergency stop paused it' },
  { match: /cancelled because the task or project changed/, kind: 'retry', reason: 'the review was cancelled' },
  { match: /runtime is not available|is not available\. Open Settings/i, kind: 'retry', reason: "the reviewer's runtime was not available" },
  { match: /^Sign in to |is signed out|not authenticated|not signed in/i, kind: 'retry', reason: 'the reviewer read as signed out' },
  { match: /^No reachable reviewer|^Available reviewers cannot guarantee/, kind: 'retry', reason: 'no reviewer was reachable' },
  { match: /Content changed while preparing review|changed after review|changed after you (approved|looked at) it|pull request head changed|during checks|could not read the reviewed diff/i, kind: 'retry', reason: 'the work changed during the review' },
  { match: /did not confirm reading the whole diff/, kind: 'another reviewer', reason: 'the reviewer did not confirm it read the whole diff', waitMs: 0 },
  { match: /larger than what the reviewer read/, kind: 'retry', reason: 'the change grew after the review', waitMs: 0 },
  { match: /reviewer approval missing/, kind: 'retry', reason: 'the review must run again before merging' },
  { match: /^Waiting for you: multipart review approval incomplete$/, kind: 'retry', reason: 'the review must run again before merging', waitMs: 0 },
  { match: /diff too large for the reviewer/, kind: 'retry', reason: 'the review must run again to record what the reviewer read', waitMs: 0 },
  { match: /GitHub is still checking whether the pull request can merge/, kind: 'retry', reason: 'GitHub was still checking the pull request' },
  { match: /^(Waiting for you: )?GitHub has not cleared this pull request for a merge train$/, kind: 'person', reason: 'the pull request needs GitHub merge clearance' },
  { match: /GitHub refused the merge|^Waiting for you: (git|gh|fetch|push|merge|rev-parse|diff): /, kind: 'retry', reason: 'GitHub or git failed for a moment' },
  { match: /GitHub could not .*(HTTP (5\d\d|429)|timed? ?out|ECONN|ETIMEDOUT|EAI_AGAIN|network|socket)/i, kind: 'retry', reason: 'GitHub failed for a moment' },
  { match: /GitHub could not /, kind: 'person', reason: 'GitHub refused the request' },
  { match: /diff too large for every reviewer/i, kind: 'person', reason: 'diff too large for every reviewer' },
  { match: LARGE_REVIEW_STORAGE_NOTICE, kind: 'local reviewer', reason: 'the review was too large to share with another computer' },
  { match: REVIEW_STORAGE_LIMIT, kind: 'local reviewer', reason: 'the review was too large to share with another computer' },
  // The reviewer could not judge it.
  { match: /invalid verdict/i, kind: 'another reviewer', reason: 'the reviewer gave no clear verdict' },
  { match: /diff too large for /i, kind: 'another reviewer', reason: 'the diff was too large for the reviewer', waitMs: 0 },
  { match: /Stopped after 3 review attempts/, kind: 'another reviewer', reason: 'three review attempts failed' },
  { match: /reviewer is the author/, kind: 'another reviewer', reason: 'the reviewer was the author' },
  // The builder must change the work.
  { match: /The pull request has conflicts|conflicts? with the default branch|^Needs a manual merge on GitHub: the pull request has conflicts/i, kind: 'send back', reason: 'the pull request has conflicts', waitMs: 0, note: REBASE },
  { match: /checks changed tracked files/, kind: 'send back', reason: 'the checks changed tracked files', note: 'The project checks changed tracked files. Commit what they generate, or fix the check, without changing behavior.' },
  { match: /^Waiting for you: checks: (?!no project checks|dependency setup)/, kind: 'send back', reason: 'checks failed', note: 'These checks failed before the merge. Fix them without changing behavior.' },
  // Only the person.
  { match: /Stopped after 3 reviewer rounds/, kind: 'person', reason: 'the reviewer sent it back three times' },
  { match: /Stopped after \d+ reviewer rounds/, kind: 'person', reason: 'the reviewer round limit was reached' },
  { match: /^The reviewer asks you to decide \((spending money|security|product direction|deleting data)\):/, kind: 'person', reason: 'the reviewer asks you to decide' },
  // Written under the old rules, when a reviewer handed a look at the app to the person.
  { match: /^The reviewer asks you to look:/, kind: 'person', reason: 'the reviewer asks you to look' },
  { match: /\d+ changed lines, over the \d+-line limit/, kind: 'person', reason: 'it is larger than the merge limit', waitMs: 0 },
  { match: /sensitive path/, kind: 'person', reason: 'it changes a sensitive path' },
  { match: /^Needs a manual merge on GitHub:/, kind: 'person', reason: 'it needs a manual merge on GitHub' },
  { match: /^(Stopped by the person|Review stopped|Merge stopped by the person)\./, kind: 'person', reason: 'the person stopped it' },
  { match: /secret scan/, kind: 'person', reason: 'it may add a secret' },
  { match: /over the \d+-character limit for automatic merge/, kind: 'person', reason: 'it is larger than the merge limit', waitMs: 0 },
  { match: /no project checks configured|dependency setup needs permission/, kind: 'person', reason: 'the checks need the person' },
  { match: /no GitHub destination|person review required|only the owner computer may merge|does not target the default branch|pull request identity changed/, kind: 'person', reason: 'the merge needs the person' },
]

/** @returns the way out of a notice; an unknown notice goes to the person. */
export const BLOCKED_PROOF_NOTICE = 'The builder could not run: '

export function reviewExit(notice: string | undefined): ReviewExit {
  if (notice === undefined || notice === '') return { kind: 'none', reason: 'nothing' }
  if (isGithubMergeRetry(notice)) return { kind: 'none', reason: 'waiting for the GitHub rate limit to reset' }
  if (isMergeBaseMoved(notice)) return { kind: 'none', reason: 'main moved while merging' }
  if (isMergeTurnWaiting(notice) || isMergeTurnRetry(notice)) return { kind: 'none', reason: 'waiting for the project merge turn' }
  if (notice.startsWith(MERGE_TURN_STOP)) return { kind: 'person', reason: 'merge checks take longer than the project allows' }
  if (notice.startsWith(BLOCKED_PROOF_NOTICE)) return { kind: 'person', reason: 'the builder could not run the proof' }
  if (notice.startsWith(FILE_SCOPE_NOTICE) || notice.startsWith(`${ASKS_TO_DECIDE} (${REVIEW_DECISIONS.scope}):`)) {
    return { kind: 'person', reason: 'the file scope needs a decision' }
  }
  if (notice === PERSON_APPROVED || notice === PERSON_SENT_BACK) return { kind: 'none', reason: 'nothing' }
  if (isReviewAfterMain(notice)) return { kind: 'none', reason: 'waiting for a fresh approval' }
  if (notice === UNTOUCHED_REGRESSION || notice.startsWith(UNTOUCHED_REGRESSION + '\n')) {
    return { kind: 'send back', reason: UNTOUCHED_REGRESSION.toLowerCase(), waitMs: 0, note: notice }
  }
  const rule = REVIEW_EXITS.find(each => each.match.test(notice))
  if (rule === undefined) return { kind: 'person', reason: 'unknown' }
  // Failed checks name which ones failed, so the builder knows where to look.
  const checks = /^Waiting for you: checks: (.+)$/.exec(notice)?.[1]
  const locations = commitSecretDetails(notice)
  const note = rule.note === undefined ? undefined
    : locations !== undefined ? `${rule.note}\n\nMatched added lines:\n${locations}`
    : checks !== undefined && rule.reason === 'checks failed' ? `${rule.note} Failed: ${checks}.` : rule.note
  return { kind: rule.kind, reason: rule.reason, ...(rule.waitMs === undefined ? {} : { waitMs: rule.waitMs }), ...(note === undefined ? {} : { note }) }
}

/** What the app does next for each way out, as the card says it. */
const NEXT: Record<Exclude<ReviewExitKind, 'person' | 'none'>, string> = {
  retry: 'Sparky tries again by itself.',
  'another reviewer': 'Sparky asks another reviewer.',
  'local reviewer': 'Sparky asks a reviewer on this computer.',
  'send back': 'Sparky sends it back to its builder.',
}

const PERSON_FALLBACK = 'Needs you: review it yourself or send it back.'

/** What the person does for each cause only they can settle. A test fails when a cause in the table has none. */
export const PERSON_ACTIONS: Readonly<Record<string, string>> = {
  'merge checks take longer than the project allows': MERGE_TURN_STOP_ACTION,
  'main moved during five merge attempts': 'Try the merge again.',
  'the builder still declined after a size retry': 'Resize the task or send it back with your note.',
  'both reviewers ran out of time': 'Review it yourself or split the change.',
  'the reviewer ran out of time twice': 'Review it yourself or split the change.',
  'a review part could not be completed': 'Review it yourself or split the change.',
  'the reviewer round limit was reached': 'Read the reviewer notes, then approve it, send it back with your note, or split it.',
  'the reviewer sent it back three times': 'Read the reviewer notes, then approve it, send it back with your note, or split it.',
  'diff too large for every reviewer': 'Split the task or review it yourself.',
  'the reviewer asks you to decide': "Read the reviewer's question, then approve it or send it back with your note.",
  'the file scope needs a decision': 'Review the listed paths, then adjust the task or send it back with your note.',
  'the reviewer asks you to look': 'Look at it in the running app, then approve it or send it back with your note.',
  'it needs a manual merge on GitHub': 'Open the pull request and merge it yourself.',
  'the pull request needs GitHub merge clearance': 'Open the pull request on GitHub, resolve what is blocking the merge, then try merging again.',
  'the person stopped it': 'Review it yourself, or start it again.',
  'the task changed during merge checks': 'Review the updated task before merging.',
  'the task branch changed during merge checks': 'Review the updated branch before merging.',
  'it changes a sensitive path': 'Look at that change and merge it yourself.',
  'it may add a secret': 'Take the secret out, then start it again.',
  'it is larger than the merge limit': 'Raise the limit in Project settings and it merges by itself, or merge it yourself.',
  'the checks need the person': 'Add checks to the project, or allow its setup, in Project settings.',
  'the latest main could not be brought in': 'Bring the latest main into it yourself, or send it back with your note.',
  'main conflicted with it again after 3 resolutions': 'Split the change, or hold other merges in these files until it merges.',
  'tests it did not change keep failing': 'Run those tests on main. If they pass there, send it back with what you saw.',
  'the merge needs the person': 'Open the pull request and merge it yourself.',
  'GitHub or git still cannot connect': 'Check the connection to GitHub on that computer, then try again.',
  'GitHub refused the request': 'Check the GitHub sign-in on that computer, then review it again.',
}

function sentenceCase(text: string): string {
  const trimmed = text.trim().replace(/[.\s]+$/, '')
  return trimmed === '' ? '' : trimmed[0]!.toUpperCase() + trimmed.slice(1)
}

/**
 * What a card says for a notice: the cause in plain words, then what happens next. When the app moves the task on
 * its own it says so; when only the person can, it says what to do. The raw notice is never shown as it was written.
 * @param notice - the task's review notice.
 * @param sparky - false when Sparky does not move stuck work in this project, or has used its tries on this task.
 */
export function noticeLine(notice: string, sparky = true, repair?: Pick<TaskRepair, 'count'>, againTries?: number, today?: number): string {
  if (notice === MERGE_BASE_MOVED || isMergeBaseMoved(notice)) return MERGE_BASE_MOVED
  if (isGithubMergeRetry(notice)) return notice
  if (isMergeTurnWaiting(notice) || isMergeTurnRetry(notice) || notice.startsWith(BLOCKED_PROOF_NOTICE)) return notice
  if (isNetworkRetryNotice(notice) && (againTries === undefined ? sparky : againTries < NETWORK_RETRY_LIMIT)) {
    return 'GitHub or git cannot connect. The app tries again in an hour.'
  }
  if (againTries !== undefined && mergeAgainAfter(notice, againTries) !== undefined) {
    if (isMergeBaseMoveLimit(notice)) return `${MERGE_BASE_MOVED_STOP} The merge runs again by itself.`
    return MERGE_CHECK_TIMEOUT.test(notice) ? `${notice}. The merge runs again by itself.` : 'The merge runs again by itself.'
  }
  // Reviewers were found and none of them can review where it runs. One that can may still be on a computer that
  // is off, so that way out stays in the line.
  if (/^Available reviewers cannot guarantee/.test(notice)) return 'No reviewer it can reach runs on something that can review. It looks again by itself; change what a reviewer runs on, turn on or link a computer that has one, or open the task and review it yourself.'
  if (/^No reachable reviewer/.test(notice)) return 'No reviewer can be reached. It looks again by itself; add a reviewer agent or link a computer that has one.'
  if (notice === REVIEW_UPDATE_DRAINING) return 'The computer is updating. The review retries after the update.'
  if (isBuildSizeNotice(notice)) return 'The change needs sizing before review. Sparky checks its size and retries it.'
  sparky = canRepairTask(sparky, repair, today)
  const exit = reviewExit(notice)
  if (exit.kind === 'none' || notice.startsWith(MERGE_TURN_STOP)) return notice
  const personAction = PERSON_ACTIONS[exit.reason] ?? PERSON_FALLBACK
  const locations = commitSecretDetails(notice)
  if (locations !== undefined) {
    const next = exit.kind === 'person' ? personAction : sparky ? NEXT['send back'] : PERSON_FALLBACK
    return `The commit secret check refused changes at ${locations.split('\n').join(', ')}. ${next}`
  }
  if (exit.kind === 'person') {
    // An unknown notice keeps its own words, without the app's "Waiting for you" prefix.
    // What the reviewer asks the person to decide, or to look at, is the cause: it keeps the reviewer's words.
    if (exit.reason === 'the reviewer asks you to decide' || exit.reason === 'the reviewer asks you to look' || exit.reason === 'the file scope needs a decision' || exit.reason === 'both reviewers ran out of time' || exit.reason === 'the reviewer ran out of time twice') {
      // A reviewer's question keeps its own question mark.
      const words = sentenceCase(notice)
      return `${words}${/[?!…]$/.test(words) ? '' : '.'} ${personAction}`
    }
    const cause = exit.reason === 'unknown' ? sentenceCase(notice.replace(/^Waiting for you:\s*/i, '').replace(/\s*The person needs to review( this task)?\.?$/i, '')) : sentenceCase(exit.reason)
    return `${cause}. ${personAction}`
  }
  const checks = /^Waiting for you: checks: (.+)$/.exec(notice)?.[1]
  if (exit.reason === 'the pull request has conflicts') return sparky
    ? 'Its pull request conflicts with main. Sparky brings the latest main next.'
    : notice.startsWith('Needs a manual merge on GitHub:') ? notice : `Needs a manual merge on GitHub: ${exit.reason}`
  const cause = checks === undefined ? sentenceCase(exit.reason) : `Checks failed before the merge: ${checks}`
  return `${cause}. ${sparky ? NEXT[exit.kind] : PERSON_FALLBACK}`
}

