/** Plain card transitions, emitted once by the task's owner computer. */
import type { Context } from '@deepseek-ai/cordis'
import { listenBoard } from './core/board-queue'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { CoreEvent, Project, Task, CoordinationMessage } from '../shared/contract'
import { taskReport } from '../shared/reports'
import { needsYou } from '../shared/needs-you'
import { reviewExit } from '../shared/review-exits'
import { taskStop } from './core/task-stop'
import { readJson, writeJson } from './core/store'
import type {} from './core/log'
import type {} from './core/project-chat'

export type TaskMilestone = Extract<CoreEvent, { type: 'task/milestone' }>
declare module '@deepseek-ai/cordis' {
  interface Events { 'task/milestone'(event: TaskMilestone): void }
}

/** The causes that count as a review cancelled: it stopped before its verdict, and runs again. */
const CANCELLED = ['the review was cancelled', 'the review was interrupted']

/** Persist only hashes; no results, notice bodies or question text. */
export class Milestones {
  private state: Record<string, string>
  private pending = new Map<string, TaskMilestone>()
  constructor(private readonly file: string, private readonly self: string, private readonly send: (event: TaskMilestone) => void, private readonly version = 'unknown') {
    this.state = readJson(file, {}) as Record<string, string>
  }
  private change(key: string, value: unknown, seed: boolean): boolean {
    const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    if (this.state[key] === hash) return false
    this.state[key] = hash
    writeJson(this.file, this.state)
    return !seed
  }
  private emit(projectId: string, task: Task | undefined, milestone: TaskMilestone['milestone'], at: number, by?: string, details?: Partial<Pick<TaskMilestone, 'reason' | 'messageId' | 'stopKey'>>): TaskMilestone {
    const event: TaskMilestone = { type: 'task/milestone', projectId, ...(task === undefined ? {} : { taskId: task.id, name: task.name, ...(task.code === undefined ? {} : { code: task.code }) }), milestone, at, ...(by === undefined ? {} : { by }), ...details }
    if (task !== undefined && (milestone === 'merged' || milestone === 'done')) {
      const report = taskReport(task)
      if (milestone === 'merged' || report.pr === undefined) {
        event.summary = report.summary
        if (report.pr !== undefined) event.pr = report.pr
        event.at = report.at
        if (report.by !== undefined) event.by ??= report.by
      }
    }
    // Board writes and their journal entries are synchronous. Publish afterwards
    // so a journal's actor can fill the same event, preserving lifecycle order.
    queueMicrotask(() => this.send(event))
    return event
  }
  board(project: Project, tasks: readonly Task[], seed = false): void {
    // Questions have their own milestone. The full board supplies dependency state.
    const reasons = new Map(needsYou(project, tasks, [], { owner: this.self }).map(item => [item.taskId, item.reason]))
    for (const task of tasks) {
      if (task.ownerNode !== this.self) continue
      const stop = taskStop(task, this.version)
      const reason = reasons.get(task.id)
      const flags = {
        started: task.status === 'In progress',
        finished: task.status === 'Review' && task.result !== undefined,
        'needs-you': reason !== undefined || stop !== undefined,
        'sent-back': task.status === 'Backlog' && task.feedback !== undefined,
        failed: task.error !== undefined || task.dispatchState === 'failed',
        'review-cancelled': task.reviewNotice !== undefined && CANCELLED.includes(reviewExit(task.reviewNotice).reason),
      }
      for (const [milestone, active] of Object.entries(flags)) {
        const detail = milestone === 'needs-you' ? reason : undefined
        const stopKey = milestone === 'needs-you' ? stop?.key : undefined
        if (this.change(task.id + ':' + milestone, stopKey ?? detail ?? active, seed) && active) {
          this.emit(project.id, task, milestone as TaskMilestone['milestone'], task.updatedAt, milestone === 'started' ? task.startedBy : undefined, {
            ...(detail === undefined ? {} : { reason: detail.slice(0, 160) }),
            ...(stopKey === undefined ? {} : { stopKey }),
          })
        }
      }
      // Shared board fields cover decisions made by reviewers and mergers on other computers.
      this.edge(task, 'approved', task.approvedHead !== undefined || task.dispatchState === 'awaiting_merge', task.updatedAt, task.approvalBy, seed)
      this.edge(task, 'merged', task.mergeRequest?.state === 'merged' || task.proof?.some(p => p.label === 'Merged' && p.status === 'passed') === true || task.reviewNotice?.startsWith('Merged by PerkOS Runtime') === true, task.mergeRequest?.mergedAt ?? task.updatedAt, task.mergeRequest?.mergedBy, seed)
      if (this.change(task.id + ':done', task.status === 'Done', seed) && task.status === 'Done') this.emit(project.id, task, 'done', task.updatedAt)
    }
  }
  questions(projectId: string, messages: readonly CoordinationMessage[], tasks: readonly Task[], seed = false): void {
    for (const message of messages) {
      if (message.to !== 'person' || message.ok === true || message.from !== this.self) continue
      const task = tasks.find(t => t.id === message.taskId)
      if (task !== undefined && task.ownerNode !== this.self) continue
      if (this.change('question:' + message.id, true, seed)) this.emit(projectId, task, 'question', message.ts, 'sparky', { messageId: message.id })
    }
  }
  decision(task: Task, milestone: 'approved' | 'merged', at: number, by?: string, seed = false): void {
    this.edge(task, milestone, true, at, by, seed)
  }
  private edge(task: Task, milestone: 'approved' | 'merged', active: boolean, at: number, by?: string, seed = false): void {
    if (task.ownerNode !== this.self) return
    // The edge identifies the moment. Heads and PR URLs may arrive later.
    const key = task.id + ':' + milestone
    const changed = this.change(key, active, seed)
    if (!active) this.pending.delete(key)
    else if (changed) {
      const event = this.emit(task.projectId, task, milestone, at, by)
      this.pending.set(key, event)
      queueMicrotask(() => { if (this.pending.get(key) === event) this.pending.delete(key) })
    } else {
      const event = this.pending.get(key)
      if (event === undefined) return
      if (milestone === 'merged') {
        const report = taskReport(task)
        if (report.pr !== undefined) event.pr = report.pr
        event.summary = report.summary
        event.at = report.at
      }
      if (by !== undefined) event.by ??= by
    }
  }
}

/** Install once in the core, before work begins and independently of clients. */
export function watchMilestones(ctx: Context, dataDir: string): void {
  const file = join(dataDir, 'milestones.json')
  const seed = readJson(file, undefined) === undefined
  if (seed) writeJson(file, {})
  const detector = new Milestones(file, ctx.nodes.self().id, event => {
    if (event.taskId !== undefined && (event.milestone === 'merged' || (event.milestone === 'done' && event.summary !== undefined))) {
      const task = ctx.projects.task(event.taskId)
      if (task !== undefined) ctx.projectChat.report(task)
    }
    ctx.emit('task/milestone', event)
  }, ctx.nodes.self().version ?? 'unknown')
  for (const project of ctx.projects.list()) {
    const tasks = ctx.projects.board(project.id)
    detector.board(project, tasks, seed)
    detector.questions(project.id, ctx.coordinator.messages(project.id), tasks, seed)
  }
  listenBoard(ctx, 'milestones', { tasks: true, reviews: true, messages: true, 'merge-requests': true }, 30_000, batch => {
    const projects = ctx.projects.list()
    for (const { projectId, changes } of batch) {
      const project = projects.find(p => p.id === projectId)
      if (project === undefined) continue
      const tasks = ctx.projects.board(projectId)
      if (changes.some(change => change.topic !== 'messages')) detector.board(project, tasks)
      if (changes.some(change => change.topic === 'messages')) detector.questions(projectId, ctx.coordinator.messages(projectId), tasks)
    }
  })
  ctx.on('log/entry', entry => {
    const milestone = entry.event === 'task.approved' ? 'approved' : entry.event === 'task.pr_merged' ? 'merged' : undefined
    if (milestone === undefined || entry.projectId == null || entry.taskId == null) return
    const task = ctx.projects.task(entry.taskId, entry.projectId)
    if (task !== undefined) detector.decision(task, milestone, Date.parse(entry.ts), entry.by ?? undefined)
  })
}
