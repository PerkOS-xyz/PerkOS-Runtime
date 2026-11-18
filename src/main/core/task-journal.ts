import type { Context } from '@deepseek-ai/cordis'
import type { CoordinationMessage, Project, Task } from '../../shared/contract'
import { initiatorText, type Initiator } from '../../shared/initiator'
import { needsYou } from '../../shared/needs-you'
import { reviewExit } from '../../shared/review-exits'
import { taskJournal } from './attempt-journal'
import { journalSummary } from './log'
import { readJson, writeJson } from './store'

type Decision = 'approved' | 'sent-back' | 'answered' | 'dismissed'
export type MergePath = 'app-merger' | 'app-owner' | 'by-hand' | 'local' | 'none'
type Accounting = { since?: number; question?: string; waitedMs?: number; approvedAt?: number; workMs?: number; done?: boolean }

export class TaskJournal {
  private readonly accounts: Record<string, Accounting>

  constructor(private readonly ctx: Context, private readonly file: string) {
    let saved: unknown
    try { saved = readJson(file, {}) }
    catch (error) { ctx.get('log')?.error('io.step', 'task-journal.ts read', error) }
    this.accounts = Object.assign(Object.create(null), saved) as Record<string, Accounting>
  }

  worked(taskId: string, durationMs: number): void {
    const account = this.accounts[taskId] ?? {}
    this.save(taskId, { ...account, workMs: (account.workMs ?? 0) + durationMs })
  }

  approved(task: Task): void {
    this.save(task.id, { ...this.accounts[task.id], approvedAt: Date.now() })
  }

  people(project: Project, board: Task[], messages: CoordinationMessage[] = [], change?: { taskId: string; decision?: Decision; by?: Initiator }): void {
    const log = this.ctx.get('log')
    if (!log) return
    const items = new Map(needsYou(project, board, messages).map(item => [item.taskId, item]))
    const now = Date.now()
    const self = this.ctx.nodes.self().id
    for (const task of board) {
      if ((task.ownerNode ?? task.createdOn ?? self) !== self) continue
      const item = items.get(task.id)
      const account = this.accounts[task.id] ?? {}
      if (item && account.since === undefined) {
        this.save(task.id, { ...account, since: now, question: item.questionId })
        const reasonKind = item.questionId ? 'open-question' : task.conflicts?.length ? 'conflicts'
          : task.dispatchState === 'failed' ? 'dispatch-failed' : task.mergeRequest?.state ? 'merge-' + task.mergeRequest.state
          : task.reviewNotice ? reviewExit(task.reviewNotice).reason : 'ready-for-review'
        log.write('info', 'task.needs_person', { ...taskJournal(task), data: { reasonKind, notice: journalSummary(item.reason) } })
      } else if (!item && account.since !== undefined) {
        const changed = change?.taskId === task.id ? change : undefined
        const settled = account.question ? messages.find(message => message.id === account.question && message.ok) : undefined
        const decision = changed?.decision ?? (task.status === 'Done' || task.dispatchState === 'awaiting_merge' ? 'approved'
          : task.status === 'Backlog' && task.feedback ? 'sent-back'
          : settled?.answer && settled.settledBy !== 'sparky' ? 'answered' : 'dismissed')
        const waitedMs = Math.max(0, now - account.since)
        this.save(task.id, { ...account, since: undefined, question: undefined, waitedMs: (account.waitedMs ?? 0) + waitedMs })
        log.write('info', 'task.person_decided', {
          ...taskJournal(task), by: changed?.by,
          data: { decision, waitedMs, by: changed?.by ? initiatorText(changed.by) : settled?.settledBy ?? (decision === 'dismissed' ? 'sparky' : 'person:window') },
        })
      }
    }
  }

  done(task: Task, by?: Initiator, merge?: { via: MergePath; at?: number }): void {
    const log = this.ctx.get('log')
    const account = this.accounts[task.id] ?? {}
    const self = this.ctx.nodes.self().id
    if (!log || account.done || (task.ownerNode ?? task.createdOn ?? self) !== self) return
    const approvedAt = task.mergeApproval?.at ?? account.approvedAt ?? task.reviewedAt ?? null
    const finished = task.statusAt ?? Date.now()
    const mergedAt = merge?.at ?? (merge && merge.via !== 'none' ? finished : null)
    const reviews = task.reviews ?? []
    this.save(task.id, { ...account, done: true })
    log.write('info', 'task.done', {
      ...taskJournal(task), pr: task.pr, by,
      data: {
        mergedVia: merge?.via ?? 'none', createdAt: task.createdAt,
        firstStartedAt: task.firstStartedAt ?? null, approvedAt, mergedAt,
        leadMs: Math.max(0, (mergedAt ?? finished) - task.createdAt),
        workMs: account.workMs ?? 0,
        reviewMs: reviews.reduce((ms, review) => ms + (review.startedAt !== undefined && review.finishedAt !== undefined
          ? Math.max(0, review.finishedAt - review.startedAt) : 0), 0),
        waitedForPersonMs: account.waitedMs ?? 0, runs: task.attempt?.runNumber ?? 0, rounds: new Set(reviews.map(review => [review.attempt?.attemptId, review.round].join(':'))).size,
      },
    })
  }

  private save(taskId: string, account: Accounting): void {
    this.accounts[taskId] = account
    try { writeJson(this.file, this.accounts) }
    catch (error) { this.ctx.get('log')?.error('io.step', 'task-journal.ts save', error, { taskId }) }
  }
}
