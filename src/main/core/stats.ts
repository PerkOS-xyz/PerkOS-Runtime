/**
 * The `stats` service: this computer's part of the statistics table.
 *
 * It reads the journal (`<dataDir>/logs/YYYY-MM-DD.jsonl`) once, keeps what it read, and reads only the bytes
 * written since on the next call. It also reads the shared review records and the board state of the tasks they
 * name. The table itself is built by `statsTable` in `src/shared/stats.ts` from the answers of the computers.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { type Context, Service } from '@deepseek-ai/cordis'
import { firstDone, heldTime } from '../../shared/recap'
import type { StatDone, StatFacts, StatReview, StatStep, StatStepName, StatTaskState } from '../../shared/stats'
import { projectScope, TASK } from './board'
import type {} from './bots'
import type {} from './log'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './projects'

declare module '@deepseek-ai/cordis' {
  interface Context {
    stats: Stats
  }
}

/** The file names the journal writes (see `Log`). */
const FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
/** The events the table counts; tested on the raw line before it is parsed. */
const EVENT = /"event":"(task\.(?:created|started|run_finished|approved|finished|done|sent_back|pr_merged)|merge\.(?:ready|merging|blocked|merged)|check\.(?:finished|waiting|started)|scheduler\.(?:held|released))"/
/** A failed review whose reason is running out of time (the rule `Work` uses). */
const TIMED_OUT = /timed out|before the deadline/i

/** What was read of one file, and where the next read starts. */
interface Kept { size: number; mtimeMs: number; /** Bytes consumed: the end of the last whole line, so a partial last line is read again. */ offset: number; steps: StatStep[] }

/** @returns the step a journal line is, or undefined when it is not one the table counts. */
export function stepOf(line: string): StatStep | undefined {
  const matched = EVENT.exec(line)
  if (matched === null) return undefined
  try {
    const entry = JSON.parse(line) as Record<string, unknown>
    const at = typeof entry['ts'] === 'string' ? Date.parse(entry['ts']) : NaN
    const step = matched[1] as StatStepName
    // A scheduler line belongs to a project, not to a task.
    const scheduler = step.startsWith('scheduler.')
    const taskId = scheduler ? '' : entry['taskId']
    if (!Number.isFinite(at) || typeof taskId !== 'string' || (taskId === '' && !scheduler)) return undefined
    const data = typeof entry['data'] === 'object' && entry['data'] !== null ? entry['data'] as Record<string, unknown> : {}
    const mergedAt = typeof data['mergedAt'] === 'number' ? data['mergedAt'] : typeof data['mergedAt'] === 'string' ? Date.parse(data['mergedAt']) : NaN
    return {
      at, step, taskId,
      ...(scheduler && typeof data['limit'] === 'number' ? { limit: data['limit'] } : {}),
      // check.* lines carry none; the service fills it from the task.
      projectId: typeof entry['projectId'] === 'string' ? entry['projectId'] : '',
      ...(typeof entry['agentId'] === 'string' && entry['agentId'] !== '' ? { agentId: entry['agentId'] } : {}),
      ...(typeof data['durationMs'] === 'number' ? { ms: data['durationMs'] } : {}),
      ...(typeof entry['by'] === 'string' ? { by: entry['by'] } : {}),
      ...(step === 'merge.merged' && typeof entry['msg'] === 'string' && entry['msg'].startsWith('Merged by') ? { app: true } : {}),
      ...(Number.isFinite(mergedAt) ? { mergedAt } : {}),
    }
  } catch { return undefined }
}

export class Stats extends Service {
  private readonly dir: string
  private readonly kept = new Map<string, Kept>()
  /** The longest time a whole file took to read from its first byte, in milliseconds. */
  private coldMs = 0
  /** The first day the journal holds, as local midnight. */
  private journalFrom: number | undefined

  constructor(ctx: Context, config: { dataDir: string }) {
    super(ctx, 'stats')
    this.dir = join(config.dataDir, 'logs')
  }

  /**
   * @param range - the range in milliseconds, and one project when given.
   * @returns this computer's facts for the table.
   */
  facts(range: { from: number; to: number; projectId?: string }): StatFacts {
    const { from, to, projectId } = range
    const began = performance.now()
    this.ctx.get('log')?.flush()
    const dayMs = this.refresh()
    const readMs = performance.now() - began

    const steps: StatStep[] = []
    const scheduler: StatStep[] = []
    for (const kept of this.kept.values()) for (const step of kept.steps) (step.step.startsWith('scheduler.') ? scheduler : steps).push(step)

    // A check line carries no project: take it from the task's other lines, or from the board.
    const projectOf = new Map<string, string>()
    for (const step of steps) if (step.projectId !== '') projectOf.set(step.taskId, step.projectId)
    const onBoard = new Map<string, string | undefined>()
    const resolved: StatStep[] = []
    for (const step of steps) {
      if (step.projectId === '') {
        if (!onBoard.has(step.taskId)) onBoard.set(step.taskId, this.ctx.projects.task(step.taskId)?.projectId)
        // The board no longer has the task: the check is left out, even when other lines of the task remain.
        const board = onBoard.get(step.taskId)
        if (board === undefined) continue
        resolved.push({ ...step, projectId: projectOf.get(step.taskId) ?? board })
      } else resolved.push(step)
    }

    // The whole journal of every task that has a step in the range, so a start before the range still pairs.
    const inRange = new Set<string>()
    for (const step of resolved) if (step.at >= from && step.at <= to && (projectId === undefined || step.projectId === projectId)) inRange.add(step.taskId)
    const own = resolved.filter(step => inRange.has(step.taskId))

    const projects = this.ctx.projects.list()
    const reviews: StatReview[] = []
    for (const project of projects) {
      if (projectId !== undefined && project.id !== projectId) continue
      for (const record of this.ctx.projects.reviews(project.id)) {
        const at = record.finishedAt ?? record.createdAt
        if (at < from || at > to) continue
        reviews.push({
          id: record.id, projectId: record.projectId, taskId: record.taskId, round: record.round, agentId: record.agentId, nodeId: record.nodeId,
          state: record.state, timedOut: record.state === 'failed' && TIMED_OUT.test(record.note),
          createdAt: record.createdAt,
          ...(record.reasons === undefined ? {} : { reasons: record.reasons }),
          ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
          ...(record.starts === undefined ? {} : { starts: record.starts }),
          ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
        })
      }
    }
    const tasks: StatTaskState[] = []
    for (const taskId of new Set(reviews.map(record => record.taskId))) {
      const task = this.ctx.projects.task(taskId)
      if (task === undefined) continue
      tasks.push({ taskId, status: task.status, ...(task.dispatchState === undefined ? {} : { dispatchState: task.dispatchState }), ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode }) })
    }

    // Tasks that went to Done in the range and are still Done, from the shared status history: it holds what the
    // journal only writes since task.done existed, and what a computer that is now offline did.
    const done: StatDone[] = []
    const oplog = this.ctx.get('oplog')
    if (oplog !== undefined) {
      for (const project of projects) {
        if (projectId !== undefined && project.id !== projectId) continue
        const board = new Map(this.ctx.projects.board(project.id).map(task => [task.id, task]))
        const history = oplog.history(projectScope(project.id), TASK, 'status').map(change => ({ taskId: change.entityId, status: String(change.value), at: change.at }))
        for (const [taskId, at] of firstDone(history, new Map([...board].map(([id, task]) => [id, task.status])), { from, to })) {
          const task = board.get(taskId)!
          done.push({ taskId, projectId: project.id, at, name: task.name, ...(task.code === undefined ? {} : { code: task.code }), ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode }) })
        }
      }
    }
    const held = heldTime(scheduler.filter(step => projectId === undefined || step.projectId === projectId), { from, to }, Date.now())

    const self = this.ctx.nodes.self()
    return {
      nodeId: self.id, nodeName: self.name, from, to,
      projects: projects.map(project => ({ id: project.id, name: project.name })),
      agents: this.ctx.bots.list().map(bot => ({ id: bot.id, name: bot.name })),
      steps: own, reviews, tasks, done, held,
      ...(this.journalFrom === undefined ? {} : { journalFrom: this.journalFrom }),
      readMs: Math.round(readMs * 100) / 100, dayMs: Math.round(dayMs * 100) / 100, coldDayMs: Math.round(this.coldMs * 100) / 100,
    }
  }

  /**
   * Reads what was written since the last call.
   * @returns how long the slowest file took to read, in milliseconds.
   */
  private refresh(): number {
    let names: string[] = []
    try { names = readdirSync(this.dir).filter(name => FILE.test(name)) } catch { /* No journal yet. */ }
    for (const name of [...this.kept.keys()]) if (!names.includes(name)) this.kept.delete(name)
    const first = [...names].sort()[0]
    const day = first === undefined ? undefined : /^(\d{4})-(\d{2})-(\d{2})/.exec(first)
    this.journalFrom = day === null || day === undefined ? undefined : new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime()
    let slowest = 0
    for (const name of names) {
      const began = performance.now()
      const fresh = !this.kept.has(name)
      if (this.read(name)) {
        const took = performance.now() - began
        slowest = Math.max(slowest, took)
        if (fresh) this.coldMs = Math.max(this.coldMs, took)
      }
    }
    return slowest
  }

  /** @returns whether bytes were read. */
  private read(name: string): boolean {
    const path = join(this.dir, name)
    try {
      const stat = statSync(path)
      let kept = this.kept.get(name)
      // A file that shrank was replaced: start it again.
      if (kept !== undefined && stat.size < kept.offset) kept = undefined
      if (kept !== undefined && stat.size === kept.size && stat.mtimeMs === kept.mtimeMs) return false
      const next: Kept = kept ?? { size: 0, mtimeMs: 0, offset: 0, steps: [] }
      const length = stat.size - next.offset
      if (length > 0) {
        const buffer = Buffer.alloc(length)
        const fd = openSync(path, 'r')
        try { readSync(fd, buffer, 0, length, next.offset) } finally { closeSync(fd) }
        const end = buffer.lastIndexOf(0x0a)
        // Only whole lines count; a partial last line waits for the next read.
        if (end >= 0) {
          for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
            const step = stepOf(line)
            if (step !== undefined) next.steps.push(step)
          }
          next.offset += end + 1
        }
      }
      next.size = stat.size
      next.mtimeMs = stat.mtimeMs
      this.kept.set(name, next)
      return length > 0
    } catch { return false }
  }
}
