import { cannotRunCommands } from '../../shared/command-status'
import { taskJournal } from './attempt-journal'
import type { JournalEvent } from '../../shared/journal-events'
/**
 * The `repair` service: Sparky moves stuck work on its own.
 *
 * Every minute, the computer that owns a task looks at tasks in Review with
 * a notice. A backup can retry after ten minutes of owner silence and thirty
 * minutes without a lease renewal.
 * The notice's way out comes from the shared
 * table (`review-exits`): review again, ask another reviewer, or send the work
 * back to its builder with the reason. What only the person can do becomes one
 * question with a button. A task that waits for a parent stuck for hours asks
 * the person whether to drop the wait.
 *
 * Rules: one action each time a notice appears; a cause that comes back after
 * Sparky moved the task is acted on again. At most two repairs per task in a
 * version and twenty per project a day, then the person is asked.
 * Merge gates are never skipped: a review again still goes through every gate.
 * Each repair shows on the card, in the project chat and in the event log, and
 * the project setting "Stuck work" turns it off.
 */
import { createHash } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, CoordinationAction, Project, Task, TaskRepair } from '../../shared/contract'
import { projectChatId } from '../../shared/chats'
import { canRepairTask, CHANGED_AFTER_MAIN, commitSecretDetails, isWorkRetryNotice, mergeAgainTries, MERGE_CARD_CONFLICT, PERSON_ACTIONS, REPAIR_PER_DAY, REPAIR_PER_TASK, repairsToday, mergeMainNote, resolveConflictsNote, REVIEW_AFTER_MAIN, REVIEW_EXIT_WAIT_MS, reviewExit, type ReviewExit, type ReviewExitKind } from '../../shared/review-exits'
import { isNetworkRetryNotice, NETWORK_RETRY_LIMIT, NETWORK_RETRY_MS, stopNetworkRetry } from '../../shared/review-exits'
import { roundLimitRethinking, roundTwoRethinking } from '../../shared/review-rounds'
import { DEFAULT_MERGE_MAX_DIFF, DEFAULT_MERGE_MAX_LINES, editedSinceReview, waitingForReviewer } from '../../shared/review'
import { sparkyOf } from '../../shared/setup'
import { wasMerged } from '../../shared/leftover'
import { ASKED, ASKED_AGAIN } from '../../shared/sparky-notes'
import { canOfferDropWait, isStoppedTask, MANY_WAITING_TASKS, stoppedTaskWaiters, waitingTasksLine } from '../../shared/needs-you'
import { splitParts } from '../../shared/tasks'
import type { Initiator } from '../../shared/initiator'
import { git, type TaskPushRepair } from './git'
import { projectScope, TASK } from './board'
import { outsideWaitTarget } from './outside-waits'
import type { BoardPass, PassWrite } from './projects'
import type {} from './bots'
import type {} from './chats'
import type {} from './coordinator'
import type {} from './log'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './projects'
import type {} from './work'

/** Count one outcome for this build attempt, including when the task has moved away. */
export function journalCommandRepair(ctx: Context, task: Task, runId: string, agent: Bot, moved: boolean): void {
  ctx.get('log')?.write('info', moved ? 'repair.build_commands_moved' : 'repair.build_commands_asked', {
    projectId: task.projectId, taskId: task.id, taskCode: task.code, runId, agentId: agent.id,
    attemptId: task.attempt?.runId === runId ? task.attempt.attemptId : null,
    msg: `${agent.name} cannot run commands.`,
    data: { reason: 'the builder could not run commands' },
  })
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    repair: Repair
  }
}

export interface RepairConfig {
  /** How often to look, in milliseconds; 0 looks only when asked (tests). */
  everyMs?: number
}

/** How long a notice must stand before Sparky acts on it. */
export const STUCK_MS = REVIEW_EXIT_WAIT_MS
export const REPAIR_OWNER_AWAY_MS = 10 * 60_000
/** How long nobody may be able to review before the person is asked. */
export const NO_REVIEWER_MS = 2 * 60 * 60_000
/** How long a dependency may stay stopped before the waiting task asks the person. */
export const PARENT_STUCK_MS = 2 * 60 * 60_000
/** Repairs per task in one app version. */
export const PER_TASK = REPAIR_PER_TASK
/** Repairs per project in a day. */
export { REPAIR_PER_DAY as PER_DAY }
const DAY = 24 * 60 * 60_000
const MESSAGE = 'coordination'
const WAIT_QUESTION = 'Waiting on a stopped task: '
const STOP_FIELDS = ['status', 'dispatchState', 'reviewNotice'] as const
type StopState = Partial<Pick<Task, typeof STOP_FIELDS[number]>>

/** Journal the size question when a builder cannot split again. */
export function recordSizeRepair(ctx: Context, task: Task, detail?: string): void {
  ctx.get('log')?.write('info', 'repair.asked', {
    projectId: task.projectId, taskId: task.id, taskCode: task.code, msg: detail,
    data: { reason: 'change size before review' },
  })
}

type RepairKind = Exclude<ReviewExitKind, 'person' | 'none'>

const CARD: Record<RepairKind, string> = {
  retry: 'Sparky reviews it again',
  'another reviewer': 'Sparky asks another reviewer',
  'local reviewer': 'Sparky asks a reviewer on this computer',
  'send back': 'Sparky sent it back',
}
const EVENT: Record<RepairKind, JournalEvent> = {
  retry: 'repair.retried',
  'another reviewer': 'repair.reviewer',
  'local reviewer': 'repair.reviewer',
  'send back': 'repair.sent_back',
}

/** @returns a short, stable id for one appearance of a cause on one task. */
export function repairSignature(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

export class Repair extends Service {
  static readonly inject = ['projects', 'oplog', 'nodes', 'work', 'bots', 'chats']

  private looking: Promise<void> | undefined
  private readonly offlineSince = new Map<string, number>()

  constructor(ctx: Context, private readonly config: RepairConfig = {}) {
    super(ctx, 'repair')
    ctx.on('nodes/event', (node, event) => {
      if (event.type !== 'activity/link') return
      if (ctx.nodes.reachable().has(node)) this.offlineSince.delete(node)
      else if (!this.offlineSince.has(node)) this.offlineSince.set(node, Date.now())
    })
    const every = config.everyMs ?? 60_000
    if (every > 0) {
      const timer = setInterval(() => {
        const started = performance.now()
        void this.pass().catch(error => this.ctx.get('log')?.write('error', 'repair.failed', {
          data: { error, durationMs: Math.round(performance.now() - started) },
        }))
      }, every)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer))
    }
  }

  /** Look at every project once; a look asked for during one shares it. */
  pass(): Promise<void> {
    this.looking ??= Promise.resolve().then(() => this.ctx.projects.batchBoardChanges(() => this.look())).finally(() => { this.looking = undefined })
    return this.looking
  }

  /**
   * The person asked for a review again, from a message or the card.
   * @param by - who asked, for the journal.
   * @returns whether this computer started it; another owner picks it up.
   */
  reviewAgain(task: Task, by?: Initiator): boolean {
    if (!this.ctx.projects.owns(task)) return false
    const version = this.version()
    const current = task.repair?.version === version ? task.repair : this.fresh(version, task.repair)
    // The person's own ask is a new start: a task stopped after three rounds is read again.
    const started = this.ctx.work.repairReview(task.id, { ...current, note: ASKED_AGAIN }, true)
    if (started) this.ctx.get('log')?.write('info', 'review.asked_again', { projectId: task.projectId, taskId: task.id, taskCode: task.code, by })
    return started
  }

  private async look(): Promise<void> {
    if (this.ctx.get('brakes')?.stopped === true) return
    const self = this.ctx.nodes.self().id
    const boards = this.ctx.projects.boardSnapshot()
    const writes: PassWrite[] = []
    const reachable = this.ctx.nodes.reachable()
    const linked = new Map(this.ctx.nodes.list().map(node => [node.id, node.lastSeenAt]))
    const checking = new Set([...boards.values()].flatMap(({ project }) => project.routingOrder))
    for (const node of this.offlineSince.keys()) {
      if (!checking.has(node) || reachable.has(node)) this.offlineSince.delete(node)
    }
    for (const node of checking) {
      if (node !== self && !reachable.has(node)) {
        this.offlineSince.set(node, Math.max(this.offlineSince.get(node) ?? 0, linked.get(node) ?? 0) || Date.now())
      }
    }
    for (const entry of boards.values()) {
      const { project, tasks: board, byId } = entry
      // Split tasks whose parts are done, and questions whose cause ended, for the ones no board change announces.
      this.ctx.get('coordinator')?.finishSplits(project.id, board)
      this.ctx.get('coordinator')?.settle(project.id, entry)
      this.carryRequests(project, self, byId, writes)
      await this.ctx.work.recheckBase(project.id, entry)
      const now = Date.now()
      const budget = { today: repairsToday(board, now) }
      const noticeAt = this.ctx.oplog.changedAt(projectScope(project.id), TASK, 'reviewNotice')
      for (const task of board) {
        if (task.status !== 'Review' || this.ctx.projects.currentBoardTask(project.id, task.id) !== task) continue
        if (task.ownerNode !== self) {
          if (this.isRepairBackup(project.id, task)) await this.stuckReview(project, task, noticeAt, budget, now, board, true)
          continue
        }
        if (task.dispatchState === 'awaiting_merge' && task.approvalBy === 'person' && task.mergeRequest?.reason === MERGE_CARD_CONFLICT) {
          if (project.selfRepair !== false) await this.repairMergeCard(project, task, now)
          continue
        }
        if (task.reviewNotice === 'Waiting for you: no GitHub destination') {
          try {
            if (await this.ctx.work.repairEmptyApproval(task)) continue
          } catch (error) {
            this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: error })
          }
          if (this.ctx.projects.currentBoardTask(project.id, task.id) !== task) continue
        }
        await this.stuckReview(project, task, noticeAt, budget, now, board)
      }
    }
    this.askAboutWaits(boards, self, Date.now())
    this.ctx.projects.writePass(writes)
  }

  private isRepairBackup(projectId: string, task: Task): boolean {
    const project = this.ctx.projects.project(projectId)
    const owner = task.ownerNode
    if (!project || project.selfRepair === false || project.review !== 'reviewer' || owner === undefined
      || this.ctx.projects.isLocalOnly(projectId) || project.plainFolderHost !== undefined || this.ctx.nodes.updater?.draining) return false
    const order = project.routingOrder
    const index = order.indexOf(owner)
    const offline = this.offlineSince.get(owner)
    if (index < 0 || offline === undefined) return false
    const online = this.ctx.nodes.reachable()
    if (online.has(owner)) return false
    const now = Date.now()
    if (now - offline < REPAIR_OWNER_AWAY_MS || !this.ctx.projects.reviewRepairLeaseExpired(task, now)) return false
    const self = this.ctx.nodes.self().id
    return [...order.slice(index + 1), ...order.slice(0, index)].find(node => node === self || online.has(node)) === self
  }

  private async repairMergeCard(project: Project, task: Task, now: number): Promise<void> {
    const card = task.mergeRequest
    if (card?.state !== 'blocked' || card.head !== task.approvedHead || card.pr !== task.pr
      || task.agentId === undefined || task.worktree === undefined || task.pushRepo === undefined || task.branch === undefined) return
    if (this.ctx.nodes.updater?.updating) return
    const since = Math.max(card.blockedAt ?? this.ctx.work.mergeCardReasonSince(task), task.mergeApproval?.at ?? 0)
    if (!Number.isFinite(since) || now - since < 5 * 60_000) return
    const signature = repairSignature(card.id, card.head, String(task.mergeApproval?.at ?? since))
    const stillApproved = (): boolean => {
      const current = this.ctx.projects.task(task.id)
      return current?.status === 'Review' && this.ctx.projects.owns(current)
        && current.dispatchState === 'awaiting_merge' && current.approvalBy === 'person'
        && current.approvedHead === card.head && current.pr === card.pr && current.mergeApproval?.at === task.mergeApproval?.at
    }
    if (await this.ctx.work.reconcilePullRequest(task) !== 'OPEN' || !stillApproved()) return
    const currentCard = this.ctx.projects.task(task.id)?.mergeRequest
    if (currentCard?.id !== card.id || currentCard.state !== 'blocked' || currentCard.reason !== MERGE_CARD_CONFLICT
      || this.ctx.projects.project(project.id)?.selfRepair === false || this.ctx.get('brakes')?.stopped
      || this.ctx.nodes.updater?.updating) return
    const reason = 'the pull request has conflicts'
    this.journal('repair.merging_main', task, reason, since, { data: { card: true } })
    try {
      let pushRepair: TaskPushRepair | undefined
      const result = await this.ctx.work.bringUpToDate(task.id, true, repair => { pushRepair = repair })
      if (result.kind === 'conflicts' && result.kept) {
        let sent = false
        try {
          if (await this.ctx.work.reconcilePullRequest(task) !== 'OPEN' || !stillApproved()) return
          this.ctx.work.sendBack(task.id, resolveConflictsNote(result.files), 'sparky', { kind: 'sparky' }, result.files)
          sent = true
          this.ctx.projects.record(task.id, { conflictCardRepair: signature })
          this.journal('repair.sent_back', task, reason, since, { data: { card: true, files: result.files } })
        } finally {
          if (!sent) await git(task.worktree, ['merge', '--abort'])
        }
      } else if ((result.kind === 'merged' || result.kind === 'current') && stillApproved()) {
        const updated = result.kind === 'merged' ? await this.ctx.work.approvalAfterMain(task, task.worktree, pushRepair) : undefined
        if (!stillApproved()) return
        if (updated != null) {
          this.ctx.projects.record(task.id, updated)
          await this.ctx.work.checkMerges()
          return
        }
        const notice = updated === null ? CHANGED_AFTER_MAIN : REVIEW_AFTER_MAIN
        const approval = { dispatchState: null, approvedHead: null, approvalBy: null, mergeApproval: null, conflictCardRepair: signature } as const
        if (this.ctx.projects.project(project.id)?.review === 'reviewer') {
          const repair = task.repair ?? this.fresh(this.version())
          const started = this.ctx.work.repairReview(task.id, { ...repair, note: notice }, true)
          this.ctx.projects.record(task.id, {
            ...approval,
            reviewNotice: notice,
            ...(started ? {} : { reviewAttempt: null, reviewedBy: null, reviewedOn: null, reviewedAt: null, reviewRounds: null, uncountedReviews: null }),
          })
        } else this.ctx.projects.record(task.id, { ...approval, reviewNotice: notice })
      }
    } catch (error) {
      this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: error })
    }
  }

  private async stuckReview(project: Project, task: Task, noticeAt: Map<string, string>, budget: { today: number }, now: number, board: readonly Task[], backup = false): Promise<void> {
    if (task.dispatchState === 'awaiting_merge' && task.approvalBy === 'person' && task.reviewNotice === 'Person decided.') return
    const notice = task.reviewNotice
    const network = isNetworkRetryNotice(notice)
    if (notice === undefined || (!network && isWorkRetryNotice(notice)) || task.reviewAttempt !== undefined
      || task.reviews?.some(review => review.state === 'queued' || review.state === 'reviewing')) return
    let exit = reviewExit(notice)
    if (backup && ((exit.kind !== 'retry' && exit.kind !== 'another reviewer') || task.approvalBy === 'person')) return
    const lines = /(\d+) changed lines, over the \d+-line limit/.exec(notice)?.[1]
    const chars = /(\d+) characters, over the \d+-character limit for automatic merge/.exec(notice)?.[1]
    if ((lines !== undefined && Number(lines) <= (project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES))
      || (chars !== undefined && Number(chars) <= (project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF))) {
      if (!backup) this.retryAfterLimitRaise(task)
      return
    }
    if (project.review !== 'reviewer' && commitSecretDetails(notice) === undefined) return
    const since = Date.parse(noticeAt.get(task.id) ?? '')
    if (!Number.isFinite(since)) return
    const rounds = task.reviewRounds ?? 0
    if (notice === roundTwoRethinking || notice === roundLimitRethinking(rounds)) {
      if (now - since >= 10 * 60_000 && !this.ctx.get('coordinator')?.isRethinking(task.id)) this.ctx.work.fallBackFromRethink(task)
      return
    }
    if (project.selfRepair === false) return
    if (/^Stopped after \d+ reviewer rounds/.test(notice) && this.ctx.get('coordinator')?.messages(project.id)
      .some(message => message.taskId === task.id && message.kind === 'question' && message.to === 'person' && message.review && message.ts >= since)) return
    if (exit.kind === 'none') return
    // The owner merges a reviewer-approved task again by itself: no review again, no repair try.
    if (mergeAgainTries(task) !== undefined) return
    // The owner brings the latest main into a reviewer-approved task itself: no repair try, no daily budget.
    if (task.approvalBy === 'reviewer' && task.dispatchState === 'awaiting_merge' && exit.reason === 'the pull request has conflicts') return
    const version = this.version()
    const repair = task.repair?.version === version ? task.repair : this.fresh(version, task.repair)
    if (network) {
      if ((task.mergeAgain?.tries ?? 0) >= NETWORK_RETRY_LIMIT || !canRepairTask(true, repair, budget.today)) {
        this.ctx.projects.record(task.id, { reviewNotice: stopNetworkRetry(notice) })
        return
      }
      // A notice with no saved approval to retry starts a new review.
      exit = { kind: 'retry', reason: 'GitHub or git still cannot connect', waitMs: NETWORK_RETRY_MS }
    }
    // One action per time the notice appeared: the same cause coming back later is a new one to act on.
    const signature = repairSignature(task.id, exit.kind, exit.reason, new Date(since).toISOString())
    if (repair.done.includes(signature)) return
    // Recognize questions recorded before signatures stopped including the app version.
    if (task.repair !== undefined && repair.done.includes(repairSignature(task.id, exit.kind, exit.reason, task.repair.version, new Date(since).toISOString()))) {
      if (!backup) this.ctx.projects.record(task.id, { repair: { ...repair, done: [...repair.done, signature] } })
      return
    }
    // The review pass already looks for a reviewer every time; the person hears about it after a long wait.
    if (waitingForReviewer(notice)) {
      if (backup) return
      if (now - since < NO_REVIEWER_MS || this.ctx.work.hasReviewer(project, task)
        || this.ctx.get('health')?.hasOpenReviewerProposal(this.ctx.nodes.self().id)) return
      return this.askPerson(task, repair, signature, `Has had no reviewer for ${hours(now - since)}`, undefined, 'Add a reviewer agent that can review, change what a reviewer runs on, or link a computer that has one.', { reason: 'no reviewer', since })
    }
    if (now - since < (exit.waitMs ?? (backup ? REPAIR_OWNER_AWAY_MS : STUCK_MS))) return
    const stood = { reason: exit.reason, since }
    if (exit.kind === 'person' || (exit.kind === 'send back' && task.agentId === undefined)) {
      return this.askPerson(task, repair, signature, exit.reason === 'unknown' ? 'Needs you' : capitalize(exit.reason), exit.kind === 'person' && /reviewer sent it back|reviewer round limit|unknown/.test(exit.reason) ? { kind: 'review-again', label: 'Review it again' } : undefined, notice, stood)
    }
    const prState = backup ? undefined : await this.ctx.work.reconcilePullRequest(task)
    if (prState === 'MERGED' || prState === 'CLOSED' || this.ctx.projects.currentBoardTask(project.id, task.id) !== task) return
    // Sending work back already waits until GitHub confirms the PR is open.
    if (exit.kind === 'send back' && prState !== 'OPEN') return
    if (!canRepairTask(true, repair, budget.today)) {
      if (backup) return
      const why = !canRepairTask(true, repair) ? `Sparky already moved it ${repair.count} times` : `Sparky made ${REPAIR_PER_DAY} repairs in this project today`
      return this.askPerson(task, repair, signature, `Still stuck: ${exit.reason}`, { kind: 'review-again', label: 'Review it again' }, `${why}, so it is yours now.\n\n${notice}`, stood)
    }
    if (await this.act(project, task, exit as ReviewExit & { kind: RepairKind }, repair, signature, now, since, board, backup)) budget.today += 1
  }

  private retryAfterLimitRaise(task: Task): void {
    const note = 'The limit was raised: reviewing it again to merge.'
    const repair = task.repair ?? this.fresh(this.version())
    const coordinator = this.ctx.get('coordinator')
    const open = coordinator?.messages(task.projectId).find(message => message.kind === 'question' && message.to === 'person' && message.ok !== true && message.taskId === task.id)
    if (!this.ctx.work.repairReview(task.id, { ...repair, note }, true)) return
    if (open !== undefined) coordinator?.close(task.projectId, open.id, 'The limit was raised.')
    this.ctx.get('log')?.write('info', 'merge.retried', {
      projectId: task.projectId, taskId: task.id, taskCode: task.code, msg: note, data: { reason: 'merge limits changed' },
    })
  }

  /**
   * Journal one repair with why and how long the work stood stuck, for the self-repair score.
   * @param since - when the notice appeared, in milliseconds.
   */
  private journal(event: JournalEvent, task: Task, reason: string, since: number, fields: { msg?: string; data?: Record<string, unknown> } = {}): void {
    this.ctx.get('log')?.write('info', event, {
      ...taskJournal(task),
      ...(fields.msg === undefined ? {} : { msg: fields.msg }),
      data: { ...fields.data, reason, stuckMs: Math.max(0, Date.now() - since) },
    })
  }

  /** @returns whether Sparky did something. */
  private async act(project: Project, task: Task, exit: ReviewExit & { kind: RepairKind }, repair: TaskRepair, signature: string, now: number, since: number, board: readonly Task[], backup: boolean): Promise<boolean> {
    const started = performance.now()
    const duration = () => Math.round(performance.now() - started)
    const note = `${CARD[exit.kind]}: ${exit.reason}.`
    const previous = task.reviews?.at(-1)
    const avoid = task.reviewRetry?.reviewer ?? (previous === undefined ? undefined : `${previous.nodeId}:${previous.agentId}`)
    const next: TaskRepair = {
      ...repair, count: repair.count + 1, done: [...repair.done, signature].slice(-20), times: [...repair.times, now].filter(at => now - at < DAY).slice(-20), note,
      ...(exit.kind === 'another reviewer' && avoid !== undefined ? { avoid } : {}),
    }
    if (exit.kind !== 'another reviewer') delete next.avoid
    if (exit.kind === 'local reviewer') next.localReviewNotice = task.reviewNotice
    else delete next.localReviewNotice
    if (exit.kind === 'send back' && exit.reason === 'the pull request has conflicts' && task.worktree !== undefined && task.pushRepo !== undefined && task.branch !== undefined) {
      this.ctx.projects.record(task.id, { repair: { ...next, note: 'Sparky is merging the latest main into it.' } })
      void this.mergeMain(project, task, next)
      this.journal('repair.merging_main', task, exit.reason, since, { data: { count: next.count } })
      return true
    }
    if (exit.kind === 'send back') {
      const secretLocations = commitSecretDetails(task.reviewNotice)
      if (secretLocations === undefined) this.ctx.projects.record(task.id, { repair: next })
      else {
        const current = this.ctx.projects.task(task.id)
        if (current?.status !== 'Review' || current.reviewNotice !== task.reviewNotice || !this.ctx.projects.owns(current)) return false
        const paths = secretLocations.split('\n').map(location => location.slice(0, location.lastIndexOf(':')))
        next.secretFiles = [...new Set([...(repair.secretFiles ?? []), ...paths])]
      }
      // A builder asked to fix a failed check needs what the check printed, not only its name.
      const printed = exit.reason === 'checks failed' && task.mergeCheckOutput !== undefined ? `\n\nWhat the failed check printed:\n${task.mergeCheckOutput.slice(-3_000)}` : ''
      const mainChanges = exit.reason === 'checks failed' ? this.mergesSinceReview(task, board) : ''
      const blocked = cannotRunCommands(this.ctx.bots.get(task.agentId ?? ''), project.id)
      try { this.ctx.work.sendBack(task.id, `${exit.note ?? exit.reason}${mainChanges}${printed}`) } catch (error) {
        this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: { error, durationMs: duration() } })
        return false
      }
      if (secretLocations !== undefined) this.ctx.projects.record(task.id, { repair: next })
      if (blocked) return true // The command retry journals the move or the handoff to the person.
    } else if (backup) {
      if (!await this.ctx.work.takeOverReviewRepair(task, next, () => this.isRepairBackup(project.id, task))) return false
    } else if (!this.ctx.work.repairReview(task.id, next)) return false
    this.tell(project, task, note)
    this.journal(EVENT[exit.kind], task, exit.reason, since, { msg: note, data: { notice: task.reviewNotice, count: next.count, durationMs: duration() } })
    return true
  }

  private mergesSinceReview(task: Task, board: readonly Task[]): string {
    const reviewedAt = task.reviewedAt
    if (reviewedAt === undefined) return ''
    const merged = board
      .filter(other => other.id !== task.id && other.status === 'Done' && wasMerged(other))
      .map(other => ({ task: other, doneAt: other.statusAt ?? other.mergeRequest?.mergedAt ?? other.updatedAt }))
      .filter(other => other.doneAt > reviewedAt)
      .sort((a, b) => b.doneAt - a.doneAt)
      .slice(0, 5)
      .map(({ task: other }) => other.code === undefined ? other.name : `${other.code} (${other.name})`)
    return merged.length === 0 ? '' : `\n\nMain changed after your work was reviewed. These tasks merged since: ${merged.join(', ')}. Bring your tests in line with what they changed.`
  }

  /** Merge the latest main into a conflicting task and review it again, or send it back with the conflicting files. */
  private async mergeMain(project: Project, task: Task, repair: TaskRepair): Promise<void> {
    const started = performance.now()
    const duration = () => Math.round(performance.now() - started)
    let outcome: 'reviewed again' | 'sent back' | 'skipped' | 'failed' = 'skipped'
    const sendBack = async (files: readonly string[], kept = false): Promise<void> => {
      if (await this.ctx.work.reconcilePullRequest(task) !== 'OPEN') return
      const note = `Sparky sent it back: the latest main conflicts with it${files.length === 0 ? '' : ` in ${files.join(', ')}`}.`
      this.ctx.projects.record(task.id, { repair: { ...repair, note } })
      // With the merge left open in the folder, the builder only resolves the files: it often cannot run git.
      try {
        this.ctx.work.sendBack(task.id, kept ? resolveConflictsNote(files) : mergeMainNote(files))
        outcome = 'sent back'
      } catch (error) {
        outcome = 'failed'
        this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: { error, durationMs: duration() } })
      }
      this.tell(project, task, note)
    }
    try {
      const result = await this.ctx.work.bringUpToDate(task.id, true)
      if (result.kind === 'merged' || result.kind === 'current') {
        const note = 'Sparky merged the latest main into it, so it is reviewed again.'
        if (this.ctx.work.repairReview(task.id, { ...repair, note })) {
          outcome = 'reviewed again'
          this.tell(project, task, note)
        }
        return
      }
      await sendBack(result.kind === 'conflicts' ? result.files : [], result.kind === 'conflicts' && result.kept === true)
    } catch (error) {
      outcome = 'failed'
      this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: { error, durationMs: duration() } })
      try { await sendBack([]) } catch (fallbackError) {
        this.ctx.get('log')?.write('warn', 'repair.failed', { ...taskJournal(task), data: { error: fallbackError, durationMs: duration() } })
      }
    } finally {
      this.ctx.get('log')?.write('info', 'repair.merge_finished', { ...taskJournal(task), data: { outcome, durationMs: duration() } })
    }
  }

  /** After repairs finish, ask once from the computer that owns the waiting task. */
  private askAboutWaits(boards: BoardPass, self: string, now: number): void {
    const coordinator = this.ctx.get('coordinator')
    if (coordinator === undefined) return
    const times = new Map<string, Map<string, number>>()
    const sinceStopped = (task: Task): number | undefined => {
      let inProject = times.get(task.projectId)
      if (inProject === undefined) {
        inProject = this.stopTimes(task.projectId)
        times.set(task.projectId, inProject)
      }
      return inProject.get(task.id)
    }
    const version = this.version()
    for (const { project, tasks, byId: board } of boards.values()) {
      const waiters = stoppedTaskWaiters(tasks)
      const large = [...waiters].filter(([, children]) => children.size >= MANY_WAITING_TASKS)
        .sort(([, a], [, b]) => b.size - a.size)
      const open = new Map(coordinator.messages(project.id).filter(message => message.from === self && message.ok !== true
        && message.kind === 'question' && message.to === 'person' && message.taskId !== undefined
        && (message.action?.kind === 'drop-wait' || (message.action === undefined && message.text.startsWith(WAIT_QUESTION))))
        .map(message => [message.taskId, message]))
      for (const task of board.values()) {
        const waitingHere = task.ownerNode === self
        if (!waitingHere && (task.ownerNode ?? task.createdOn) !== self) continue
        const question = open.get(task.id)
        const canAsk = project.selfRepair !== false && task.status === 'Backlog'
          && (Boolean(task.parents?.length) || Boolean(task.outsideWaits?.length))
        if ((!canAsk && question === undefined) || this.ctx.projects.currentBoardTask(project.id, task.id) !== task) continue
        const targets: { parent: Task; name: string }[] = []
        if (task.status === 'Backlog' && (project.selfRepair !== false || question !== undefined)) {
          for (const id of task.parents ?? []) {
            const parent = board.get(id)
            if (parent !== undefined) targets.push({ parent, name: label(parent) })
          }
          for (const wait of task.outsideWaits ?? []) {
            const parent = outsideWaitTarget(boards, wait)
            if (parent !== undefined && parent !== 'unknown') targets.push({ parent, name: wait.label })
          }
        }
        const stopped = targets.filter(({ parent }) => isStoppedTask(parent)
          && (parent.dispatchState !== 'held' || splitParts(parent, boards.get(parent.projectId)?.tasks ?? []).length === 0))
        const repair = task.repair?.version === version ? task.repair : this.fresh(version, task.repair)
        const offer = canAsk ? large.flatMap(([blockerId, children]) => {
          const blocker = board.get(blockerId)!
          return targets.flatMap(({ parent }) => {
            if (parent.projectId !== project.id || !canOfferDropWait(task, parent, blockerId, children)) return []
            const since = sinceStopped(blocker) ?? blocker.statusAt ?? blocker.updatedAt
            const signature = repairSignature(task.id, 'drop-blocked-wait', parent.id, blockerId, String(since))
            return repair.done.includes(signature) ? [] : [{ blocker, parent, count: children.size, signature, since }]
          })
        })[0] : undefined
        if (question !== undefined) {
          const action = question.action
          if (action?.kind === 'drop-wait' && action.blockerId !== undefined) {
            const parent = board.get(action.parentId)
            if (parent !== undefined && canOfferDropWait(task, parent, action.blockerId, waiters.get(action.blockerId))) continue
          } else if (offer === undefined && stopped.some(({ parent, name }) =>
            action?.kind === 'drop-wait' ? parent.id === action.parentId : question.text === waitQuestion(name))) continue
          coordinator.close(project.id, question.id, offer === undefined ? 'The task no longer waits on that stop.' : 'Sparky updated the offer.')
        }
        if (offer !== undefined) {
          const { blocker, parent, count, signature, since } = offer
          const title = blocker.code ?? blocker.name
          this.askPerson(task, repair, signature, `${title} is stopped and ${waitingTasksLine(count)}. Drop the wait for ${parent.code ?? parent.name}?`,
            { kind: 'drop-wait', label: 'Drop the wait', parentId: parent.id, blockerId: blocker.id },
            'The two tasks list no shared files. Keep the wait if this task needs the other task’s result.',
            { reason: 'waits behind a task holding several others', since })
          continue
        }
        if (!waitingHere || !canAsk || stopped.length === 0) continue
        for (const { parent, name } of stopped) {
          const since = sinceStopped(parent)
          if (since === undefined || now - since < PARENT_STUCK_MS) continue
          const signature = repairSignature(task.id, 'drop-wait', parent.id, String(since))
          if (repair.done.includes(signature) || repair.done.includes(repairSignature(task.id, 'drop-wait', parent.id))
            || (task.repair !== undefined && repair.done.includes(repairSignature(task.id, 'drop-wait', parent.id, task.repair.version)))) continue
          // The existing button removes same-project waits on tasks in Review.
          const canDrop = parent.projectId === project.id && parent.status === 'Review'
            && (waiters.get(parent.id)?.size ?? 0) < MANY_WAITING_TASKS
          const reason = parent.dispatchState === 'failed' || parent.dispatchState === 'held' ? parent.error : parent.reviewNotice
          this.askPerson(task, repair, signature,
            canDrop ? `Waits for ${name}, stuck in Review for ${hours(now - since)}` : waitQuestion(name),
            canDrop ? { kind: 'drop-wait', label: 'Drop the wait', parentId: parent.id } : undefined,
            [reason, canDrop ? 'Drop the wait so it can start?' : 'To let this task start, open it and remove this dependency.'].filter(Boolean).join('\n\n'),
            { reason: 'waits for a stuck task', since })
          break
        }
      }
    }
  }

  /** Replay the stop fields so wording changes and app restarts keep the same clock. */
  private stopTimes(projectId: string): Map<string, number> {
    const histories = new Map<string, Map<number, StopState>>()
    for (const field of STOP_FIELDS) {
      for (const { entityId, at, value } of this.ctx.oplog.history(projectScope(projectId), TASK, field)) {
        const history = histories.get(entityId) ?? new Map<number, StopState>()
        history.set(at, { ...history.get(at), [field]: value ?? undefined })
        histories.set(entityId, history)
      }
    }
    const times = new Map<string, number>()
    for (const [id, history] of histories) {
      const state: StopState = {}
      let since: number | undefined
      for (const [at, patch] of [...history].sort(([a], [b]) => a - b)) {
        Object.assign(state, patch)
        since = isStoppedTask(state) ? since ?? at : undefined
      }
      if (since !== undefined) times.set(id, since)
    }
    return times
  }

  /** Reviews the person asked for on a computer that does not own the task. */
  private carryRequests(project: Project, self: string, tasks: ReadonlyMap<string, Task>, writes: PassWrite[]): void {
    const scope = projectScope(project.id)
    for (const message of this.ctx.oplog.list(scope, MESSAGE)) {
      const fields = message.fields
      if (fields['carried'] === true) continue
      const action = fields['action'] as { kind?: string; nodeId?: string } | undefined
      if (fields['carry'] === true && action?.kind === 'keep-latest' && action.nodeId === self) {
        this.ctx.nodes.keepLatest(true)
        writes.push({ scope, entity: MESSAGE, id: message.id, fields: { carried: true } })
        continue
      }
      const reviewRequest = fields['reviewAgainCarry'] === true || (fields['carry'] === true && action?.kind === 'review-again')
      if (!reviewRequest || typeof fields['taskId'] !== 'string' || project.selfRepair === false) continue
      const task = tasks.get(fields['taskId'])
      if (task === undefined || task.ownerNode !== self) continue
      this.ctx.get('coordinator')?.applyReviewQuestion(project.id, message.id)
    }
  }

  /** @param stood - why and since when the work stood stuck, for the journal. */
  private askPerson(task: Task, repair: TaskRepair, signature: string, text: string, action: CoordinationAction | undefined, detail: string | undefined, stood: { reason: string; since: number }): void {
    const started = performance.now()
    const coordinator = this.ctx.get('coordinator')
    if (coordinator === undefined) return
    const open = coordinator.messages(task.projectId).find(message => message.kind === 'question' && message.to === 'person' && message.ok !== true && message.taskId === task.id)
    const asked = open === undefined || open.text !== text
    if (open !== undefined && asked) coordinator.close(task.projectId, open.id, 'The cause changed.')
    if (asked) {
      if (stood.reason === 'it is larger than the merge limit') detail = `${detail ?? ''}\n${PERSON_ACTIONS[stood.reason]}`
      if (['it is larger than the merge limit', 'diff too large for every reviewer'].includes(stood.reason)
        && task.approvalBy === 'reviewer' && task.dispatchState === 'awaiting_merge' && !editedSinceReview(task)
        && task.reviewedBy !== undefined && task.reviewedOn !== undefined) {
        detail = `${detail ?? ''}\nReviewed whole by ${task.reviewedBy} on ${task.reviewedOn}: approved.`
      }
      coordinator.ask(task, text, action, detail)
    }
    this.ctx.projects.record(task.id, { repair: { ...repair, done: [...repair.done, signature].slice(-20), note: ASKED } })
    // A question that already stood is only a reminder: it hands the person nothing new.
    this.journal('repair.asked', task, stood.reason, stood.since, { msg: `${label(task)}: ${text}`, data: { asked, durationMs: Math.round(performance.now() - started) } })
  }

  /** One line from Sparky in the project chat. */
  private tell(project: Project, task: Task, note: string): void {
    const sparky = sparkyOf(this.ctx.bots.list())
    if (sparky === undefined) return
    // In the project's shared log when the chat service is there, so every linked computer reads it.
    const chat = this.ctx.get('projectChat')
    if (chat !== undefined) chat.note(project.id, `${label(task)}: ${note}`)
    else this.ctx.chats.post(projectChatId(project.id), sparky.id, `${label(task)}: ${note}`)
  }

  private version(): string {
    return this.ctx.nodes.self().version ?? 'unknown'
  }

  private fresh(version: string, earlier?: TaskRepair): TaskRepair {
    return { version, count: 0, done: earlier?.done ?? [], times: earlier?.times ?? [], note: '', ...(earlier?.secretFiles === undefined ? {} : { secretFiles: earlier.secretFiles }) }
  }
}

function capitalize(text: string): string {
  return text === '' ? text : text[0]!.toUpperCase() + text.slice(1)
}

function label(task: Task): string {
  return `${task.code ?? 'A task'} ${task.name}`
}

function waitQuestion(name: string): string {
  return `${WAIT_QUESTION}${name}. Keep waiting?`
}

function hours(ms: number): string {
  const value = Math.floor(ms / 3_600_000)
  return value <= 1 ? 'over an hour' : `${value} hours`
}
