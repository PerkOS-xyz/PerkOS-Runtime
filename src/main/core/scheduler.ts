/**
 * The `scheduler` service: on a board that runs on its own, this computer
 * starts the tasks it does as soon as they are ready, without a model. A task
 * is ready when it waits in Backlog, every task it waits for is Done (merged,
 * for work in a repository), and its agent is free; the highest priority goes
 * first, then the oldest. A task whose computer was chosen without an agent
 * gets one picked here first (see `Work.pickAgent`).
 *
 * It leaves alone what the person stopped (`held`) and what failed twice in a
 * row (`failed`); those start again when the person starts them. Tasks with no
 * computer yet are for the person, or the leader, to give one.
 */
import { reviewHold, reviewHoldLine } from '../../shared/review-limit'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { TaskPriority } from '../../shared/contract'
import { waitingFor } from '../../shared/tasks'

export { waitingFor }
import type {} from './nodes'
import type {} from './projects'
import type {} from './work'

declare module '@deepseek-ai/cordis' {
  interface Context {
    scheduler: Scheduler
  }
}

/** How long a burst of board changes settles before a look. */
const SETTLE_MS = 300
/** A look every so often, besides the changes that start one. */
const EVERY_MS = 60_000
const RANK: Record<TaskPriority, number> = { High: 0, Medium: 1, Low: 2 }

export class Scheduler extends Service {
  static readonly inject = ['projects', 'work', 'nodes']

  private timer: NodeJS.Timeout | undefined
  private looking: Promise<string[]> | undefined
  private again = false
  /** What agents are on, so streamed text does not start a look. */
  private runs = ''

  constructor(ctx: Context) {
    super(ctx, 'scheduler')
    ctx.on('tasks/changed', () => this.soon())
    ctx.on('projects/changed', () => this.soon())
    ctx.on('work/changed', work => {
      const runs = work.map(run => `${run.taskId}:${run.state}`).sort().join(',')
      if (runs === this.runs) return
      this.runs = runs
      this.soon()
    })
    ctx.effect(() => {
      const timer = setInterval(() => this.soon(), EVERY_MS)
      timer.unref()
      this.soon()
      return () => {
        clearInterval(timer)
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = undefined
      }
    })
  }

  private soon(): void {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.look().catch((error: unknown) => { this.ctx.get('log')?.error('scheduler.look', 'scheduler.ts look', error) })
    }, SETTLE_MS)
    this.timer.unref()
  }

  /**
   * Look at every board that runs on its own and start what is ready here.
   * One look at a time; one asked for during another runs right after it.
   * @returns the tasks started.
   */
  async look(): Promise<string[]> {
    if (this.looking !== undefined) {
      this.again = true
      return this.looking
    }
    this.looking = this.startReady().finally(() => {
      this.looking = undefined
      if (this.again) {
        this.again = false
        this.soon()
      }
    })
    return this.looking
  }

  /** The projects whose new tasks wait for the review or merge queue to shrink, to log each hold once. */
  private readonly holding = new Set<string>()

  private async startReady(): Promise<string[]> {
    // The emergency stop: nothing starts on its own until Resume.
    if (this.ctx.get('brakes')?.stopped === true) return []
    try { await this.ctx.work.reviewTasks() } catch (error) { this.ctx.get('log')?.write('error', 'review.failed', { msg: 'Review reconciliation failed', data: error }) }
    if (await this.ctx.nodes.updater?.beforeWork()) return []
    const self = this.ctx.nodes.self().id
    const started: string[] = []
    for (const project of this.ctx.projects.list()) {
      if (project.autoRun !== true) continue
      const board = this.ctx.projects.board(project.id)
      // Hold automatic starts when either the review or merge queue reaches its limit.
      const hold = reviewHold(project, board)
      if (hold.held !== this.holding.has(project.id)) {
        if (hold.held) this.holding.add(project.id)
        else this.holding.delete(project.id)
        this.ctx.get('log')?.write('info', hold.held ? 'scheduler.held' : 'scheduler.released', { projectId: project.id, msg: reviewHoldLine(hold), data: hold })
      }
      if (hold.held) continue
      const waiting = waitingFor(board)
      const ready = board
        .filter(task => task.ownerNode === self && task.status === 'Backlog' && task.dispatchState === undefined && (waiting.get(task.id)?.length ?? 0) === 0)
        .sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.createdAt - b.createdAt)
      const taken = new Set<string>()
      for (const task of ready) {
        try {
          if (this.ctx.nodes.updater?.updating) return started
          const agentId = task.agentId ?? (await this.ctx.work.pickAgent(task.id)).agentId
          if (this.ctx.nodes.updater?.updating) return started
          // One task at a time per agent: the next one starts when it is free.
          if (agentId === undefined || taken.has(agentId) || this.ctx.work.busy(agentId)) continue
          taken.add(agentId)
          // The board that runs on its own: nobody pressed Start.
          this.ctx.work.start(task.id, { kind: 'sparky' })
          started.push(task.id)
        } catch (error) {
          // A task that cannot start here waits for the person instead of being tried on every look.
          if (this.ctx.projects.task(task.id)?.ownerNode === self) {
            this.ctx.projects.record(task.id, { dispatchState: 'failed', error: error instanceof Error ? error.message : String(error) })
          }
        }
      }
    }
    return started
  }
}
