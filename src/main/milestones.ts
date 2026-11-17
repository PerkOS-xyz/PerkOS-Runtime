/** Plain card transitions, emitted once by the task's owner computer. */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { CoreEvent, Project, Task, CoordinationMessage } from '../shared/contract'
import { reviewNotices, Told } from './notices'
import { readJson, writeJson } from './core/store'
import type {} from './core/log'

export type TaskMilestone = Extract<CoreEvent, { type: 'task/milestone' }>
declare module '@deepseek-ai/cordis' {
  interface Events { 'task/milestone'(event: TaskMilestone): void }
}

/** Persist only hashes; no results, notice bodies or question text. */
export class Milestones {
  private state: Record<string, string>
  constructor(private readonly file: string, private readonly self: string, private readonly send: (event: TaskMilestone) => void) {
    this.state = readJson(file, {}) as Record<string, string>
  }
  private change(key: string, value: unknown, seed: boolean): boolean {
    const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    if (this.state[key] === hash) return false
    this.state[key] = hash
    writeJson(this.file, this.state)
    return !seed
  }
  private emit(projectId: string, task: Task | undefined, milestone: TaskMilestone['milestone'], at: number, by?: string): void {
    this.send({ type: 'task/milestone', projectId, ...(task === undefined ? {} : { taskId: task.id, name: task.name, ...(task.code === undefined ? {} : { code: task.code }) }), milestone, at, ...(by === undefined ? {} : { by }) })
  }
  board(project: Project, tasks: readonly Task[], seed = false): void {
    for (const task of tasks) {
      if (task.ownerNode !== this.self) continue
      const person = reviewNotices({ projectId: project.id, projectName: project.name, tasks: [task], self: this.self, hub: false, told: new Told(), seeding: false, review: project.review, sparky: project.selfRepair !== false }).some(n => !n.body.startsWith('Merged by PerkOS Runtime'))
      const flags = {
        started: task.status === 'In progress',
        finished: task.status === 'Review' && task.result !== undefined,
        'needs-you': person,
        'sent-back': task.status === 'Backlog' && task.feedback !== undefined,
        failed: task.error !== undefined || task.dispatchState === 'failed',
      }
      for (const [milestone, active] of Object.entries(flags)) {
        const value = active && milestone === 'needs-you' ? task.reviewNotice ?? true : active
        if (this.change(task.id + ':' + milestone, value, seed) && active) this.emit(project.id, task, milestone as TaskMilestone['milestone'], task.updatedAt, milestone === 'started' ? task.startedBy : undefined)
      }
      // Shared board fields cover decisions made by reviewers and mergers on other computers.
      if (task.approvedHead !== undefined || task.dispatchState === 'awaiting_merge') this.decision(task, 'approved', task.updatedAt, task.approvalBy, seed)
      if (task.mergeRequest?.state === 'merged' || task.proof?.some(p => p.label === 'Merged' && p.status === 'passed') || task.reviewNotice?.startsWith('Merged by PerkOS Runtime')) this.decision(task, 'merged', task.mergeRequest?.mergedAt ?? task.updatedAt, task.mergeRequest?.mergedBy, seed)
      if (this.change(task.id + ':done', task.status === 'Done', seed) && task.status === 'Done') this.emit(project.id, task, 'done', task.updatedAt)
    }
  }
  questions(projectId: string, messages: readonly CoordinationMessage[], tasks: readonly Task[], seed = false): void {
    for (const message of messages) {
      if (message.to !== 'person' || message.ok === true || message.from !== this.self) continue
      const task = tasks.find(t => t.id === message.taskId)
      if (task !== undefined && task.ownerNode !== this.self) continue
      if (this.change('question:' + message.id, true, seed)) this.emit(projectId, task, 'question', message.ts, 'sparky')
    }
  }
  decision(task: Task, milestone: 'approved' | 'merged', at: number, by?: string, seed = false): void {
    if (task.ownerNode !== this.self) return
    if (this.change(task.id + ':' + milestone, [task.cycleId ?? task.createdAt, task.approvedHead ?? null, milestone === 'merged' ? task.pr ?? null : null], seed)) this.emit(task.projectId, task, milestone, at, by)
  }
}

/** Install once in the core, before work begins and independently of clients. */
export function watchMilestones(ctx: Context, dataDir: string): void {
  const detector = new Milestones(join(dataDir, 'milestones.json'), ctx.nodes.self().id, event => ctx.emit('task/milestone', event))
  for (const project of ctx.projects.list()) {
    detector.board(project, ctx.projects.board(project.id), true)
    detector.questions(project.id, ctx.coordinator.messages(project.id), ctx.projects.board(project.id), true)
  }
  ctx.on('tasks/changed', (id, tasks) => {
    const project = ctx.projects.list().find(p => p.id === id)
    if (project !== undefined) detector.board(project, tasks)
  })
  ctx.on('coordination/changed', (id, _lead, messages) => detector.questions(id, messages, ctx.projects.board(id)))
  ctx.on('log/entry', entry => {
    const milestone = entry.event === 'task.approved' ? 'approved' : entry.event === 'task.pr_merged' ? 'merged' : undefined
    if (milestone === undefined || entry.projectId == null) return
    const task = ctx.projects.board(entry.projectId).find(t => t.id === entry.taskId)
    if (task !== undefined) detector.decision(task, milestone, Date.parse(entry.ts), entry.by ?? undefined)
  })
}
