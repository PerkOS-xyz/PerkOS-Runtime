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
import { type RepairStep, repairStepOf } from '../../shared/self-repair'
import { firstDone, heldTime } from '../../shared/recap'
import { projectScope, scopeProject, TASK } from './board'
import { READ_CACHE_MS } from '../../shared/read-cache'
import type {} from './oplog'
import type { StatDone, StatFacts, StatReview, StatStep, StatStepName, StatTaskState } from '../../shared/stats'
import { activityStats, type ActivityReview } from '../../shared/activity-stats'
import { causeOf } from './health'
import type {} from './bots'
import type {} from './log'
import type {} from './nodes'
import type {} from './projects'

declare module '@deepseek-ai/cordis' {
  interface Context {
    stats: Stats
  }
}

/** The file names the journal writes (see `Log`). */
const FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
/** The events the table counts; tested on the raw line before it is parsed. */
const EVENT = /"event":"(task\.(?:created|started|run_finished|approved|finished|done|sent_back|pr_merged)|review\.(?:started|verdict|failed|resumed|not_started|cancelled)|merge\.(?:ready|merging|blocked|merged)|check\.(?:finished|waiting|started|abandoned)|scheduler\.(?:held|released))"/
/** The events the self-repair score reads (see `src/shared/self-repair.ts`); tested on the raw line before it is parsed. */
const REPAIR_EVENT = /"event":"(?:repair\.[a-z_]+|review\.asked_(?:person|again)|health\.[a-z_-]+|coordination\.settled|task\.(?:sent_back|approved|stopped))"/
/** A failed review whose reason is running out of time (the rule `Work` uses). */
const TIMED_OUT = /timed out|before the deadline/i

/** What was read of one file, and where the next read starts. */
interface Kept { size: number; mtimeMs: number; /** Bytes consumed: the end of the last whole line, so a partial last line is read again. */ offset: number; steps: StatStep[]; repairs: RepairStep[] }

interface FactsRange { from: number; to: number; projectId?: string; todayFrom?: number }
interface CachedFacts { facts: StatFacts; revision: number; sampledAt: number; checkedAt: number }
const MAX_CACHED_RANGES = 32

/** @returns the line as the self-repair score reads it, or undefined when it does not. */
export function repairOf(line: string): RepairStep | undefined {
  if (!REPAIR_EVENT.test(line)) return undefined
  try {
    const entry = JSON.parse(line) as unknown
    return typeof entry === 'object' && entry !== null ? repairStepOf(entry as Record<string, unknown>) : undefined
  } catch { return undefined }
}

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
    if (step === 'merge.merged' && data['via'] === 'local') return undefined
    const reviewId = entry['reviewId']
    if (step !== 'review.not_started' && step.startsWith('review.') && (typeof reviewId !== 'string' || (step === 'review.failed' && data['verdict'] !== 'failed'))) return undefined
    return {
      at, step, taskId,
      ...(scheduler && typeof data['limit'] === 'number' ? { limit: data['limit'] } : {}),
      // Older check lines omit the project; the service fills it from the task.
      projectId: typeof entry['projectId'] === 'string' ? entry['projectId'] : '',
      ...(typeof entry['agentId'] === 'string' && entry['agentId'] !== '' ? { agentId: entry['agentId'] } : {}),
      ...(typeof reviewId === 'string' ? { reviewId } : {}),
      ...(data['waited'] === false ? { waited: false } : {}),
      ...(typeof data['durationMs'] === 'number' ? { ms: data['durationMs'] } : typeof data['waitMs'] === 'number' ? { ms: data['waitMs'] } : {}),
      ...(typeof entry['by'] === 'string' ? { by: entry['by'] } : {}),
      ...(step === 'merge.merged' && typeof entry['msg'] === 'string' && entry['msg'].startsWith('Merged by') ? { app: true } : {}),
      ...(Number.isFinite(mergedAt) ? { mergedAt } : {}),
    }
  } catch { return undefined }
}

export class Stats extends Service {
  static readonly inject = ['projects', 'nodes', 'bots']

  private readonly dir: string
  private readonly kept = new Map<string, Kept>()
  private readonly answers = new Map<string, CachedFacts>()
  private revision = 0
  private unreadKey = ''
  /** The longest time a whole file took to read from its first byte, in milliseconds. */
  private coldMs = 0
  /** The first UTC day the journal holds. */
  private journalFrom: number | undefined

  constructor(ctx: Context, config: { dataDir: string }) {
    super(ctx, 'stats')
    this.dir = join(config.dataDir, 'logs')
    const changed = (): void => { this.revision++ }
    ctx.on('oplog/changed', scope => { if (scopeProject(scope) !== undefined) changed() })
    ctx.on('projects/changed', changed)
    ctx.on('bots/changed', changed)
    ctx.on('nodes/renamed', changed)
  }

  /**
   * @param range - the range in milliseconds, and one project when given.
   * @returns this computer's facts for the table.
   */
  facts(range: FactsRange): StatFacts {
    const key = JSON.stringify([range.from, range.to, range.projectId, range.todayFrom])
    const cached = this.answers.get(key)
    if (cached !== undefined && Date.now() - cached.checkedAt < READ_CACHE_MS) return cached.facts

    const began = performance.now()
    this.ctx.get('log')?.flush()
    const { dayMs, unread } = this.refresh()
    const readMs = performance.now() - began
    const sampledAt = Date.now()
    // Held time can grow while the requested range still extends into the future.
    if (cached !== undefined && cached.revision === this.revision && cached.sampledAt >= range.to) {
      cached.checkedAt = sampledAt
      return cached.facts
    }
    const facts = this.collect(range, unread, readMs, dayMs, sampledAt)
    this.answers.delete(key)
    this.answers.set(key, { facts, revision: this.revision, sampledAt, checkedAt: Date.now() })
    if (this.answers.size > MAX_CACHED_RANGES) {
      const oldest = this.answers.keys().next()
      if (!oldest.done) this.answers.delete(oldest.value)
    }
    return facts
  }

  private collect({ from, to, projectId, todayFrom }: FactsRange, unread: Array<number | ''>, readMs: number, dayMs: number, now: number): StatFacts {
    const steps: StatStep[] = []
    const scheduler: StatStep[] = []
    const repairs: RepairStep[] = []
    for (const kept of this.kept.values()) {
      for (const step of kept.steps) (step.step.startsWith('scheduler.') ? scheduler : steps).push(step)
      // A health notice belongs to no project: it comes only with every project.
      for (const step of kept.repairs) if (step.at >= from && step.at <= to && (projectId === undefined || step.projectId === projectId)) repairs.push(step)
    }

    // Fill project IDs missing from older journal lines.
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

    const projects = this.ctx.projects.list()
    const reviews: StatReview[] = []
    const activityReviews: ActivityReview[] = []
    for (const project of projects) {
      if (projectId !== undefined && project.id !== projectId) continue
      for (const record of this.ctx.projects.reviews(project.id)) {
        const at = record.finishedAt ?? record.createdAt
        if (todayFrom !== undefined && at <= to) {
          const { id, agentId, nodeId, taskId, projectId, state, createdAt, startedAt, finishedAt } = record
          activityReviews.push({
            id, agentId, nodeId, taskId, projectId, state, createdAt,
            ...(startedAt === undefined ? {} : { startedAt }),
            ...(finishedAt === undefined ? {} : { finishedAt }),
            ...(state === 'failed' && at >= from ? { cause: causeOf(record.note, 'unknown review failure') } : {}),
          })
        }
        if (at < from || at > to) continue
        reviews.push({
          id: record.id, projectId: record.projectId, taskId: record.taskId, round: record.round, agentId: record.agentId, nodeId: record.nodeId,
          state: record.state, timedOut: record.state === 'failed' && TIMED_OUT.test(record.note),
          ...(record.state === 'failed' ? { cause: causeOf(record.note, 'other') } : {}),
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
      tasks.push({ taskId, status: task.status, ...(task.dispatchState === undefined ? {} : { dispatchState: task.dispatchState }), ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode }), ...(task.code === undefined || task.code === '' ? {} : { code: task.code }) })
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
    for (const task of done) inRange.add(task.taskId)
    const own = resolved.filter(step => inRange.has(step.taskId))
    const held = heldTime(scheduler.filter(step => projectId === undefined || step.projectId === projectId), { from, to }, now)

    const self = this.ctx.nodes.self()
    return {
      nodeId: self.id, nodeName: self.name, from, to,
      projects: projects.map(project => ({ id: project.id, name: project.name, ...(project.review === undefined ? {} : { review: project.review }) })),
      agents: this.ctx.bots.list().map(bot => ({ id: bot.id, name: bot.name })),
      steps: own, reviews, tasks, repairs, done, held,
      ...(this.journalFrom === undefined ? {} : { journalFrom: this.journalFrom }),
      ...(todayFrom === undefined ? {} : {
        activity: activityStats(self.id, { from, to, todayFrom },
          projects.filter(project => projectId === undefined || project.id === projectId).flatMap(project => this.ctx.projects.board(project.id)),
          projectId === undefined ? steps : resolved.filter(step => step.projectId === projectId),
          activityReviews, !unread.some(day => day === '' || (day <= to && day + 86400_000 > todayFrom))),
      }),
      readMs: Math.round(readMs * 100) / 100, dayMs: Math.round(dayMs * 100) / 100, coldDayMs: Math.round(this.coldMs * 100) / 100,
    }
  }

  /**
   * Reads what was written since the last call.
   * @returns how long the slowest file took to read, in milliseconds.
   */
  private refresh(): { dayMs: number; unread: Array<number | ''> } {
    const unread: Array<number | ''> = []
    let names: string[] = []
    try { names = readdirSync(this.dir).filter(name => FILE.test(name)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread.push('') }
    const present = new Set(names)
    for (const [name, kept] of this.kept) {
      if (present.has(name)) continue
      this.kept.delete(name)
      if (kept.steps.length > 0 || kept.repairs.length > 0) this.revision++
    }
    names.sort()
    const first = names[0]
    const journalFrom = first === undefined ? undefined : Date.parse(first.slice(0, 10))
    if (this.journalFrom !== journalFrom) this.revision++
    this.journalFrom = journalFrom
    let slowest = 0
    for (const name of names) {
      const began = performance.now()
      const fresh = !this.kept.has(name)
      const read = this.read(name)
      if (read === undefined) unread.push(Date.parse(name.slice(0, 10)))
      if (read) {
        const took = performance.now() - began
        slowest = Math.max(slowest, took)
        if (fresh) this.coldMs = Math.max(this.coldMs, took)
      }
    }
    const unreadKey = JSON.stringify(unread)
    if (this.unreadKey !== unreadKey) this.revision++
    this.unreadKey = unreadKey
    return { dayMs: slowest, unread }
  }

  /** @returns whether bytes were read. */
  private read(name: string): boolean | undefined {
    const path = join(this.dir, name)
    try {
      const stat = statSync(path)
      let kept = this.kept.get(name)
      // A file that shrank was replaced: start it again.
      if (kept !== undefined && stat.size < kept.offset) {
        if (kept.steps.length > 0 || kept.repairs.length > 0) this.revision++
        kept = undefined
      }
      if (kept !== undefined && stat.size === kept.size && stat.mtimeMs === kept.mtimeMs) return false
      const next: Kept = kept ?? { size: 0, mtimeMs: 0, offset: 0, steps: [], repairs: [] }
      const length = stat.size - next.offset
      if (length > 0) {
        const buffer = Buffer.alloc(length)
        const fd = openSync(path, 'r')
        let bytes: number
        try { bytes = readSync(fd, buffer, 0, length, next.offset) } finally { closeSync(fd) }
        if (bytes !== length) return undefined
        const end = buffer.lastIndexOf(0x0a)
        // Only whole lines count; a partial last line waits for the next read.
        if (end >= 0) {
          for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
            const step = stepOf(line)
            if (step !== undefined) next.steps.push(step)
            const repair = repairOf(line)
            if (repair !== undefined) next.repairs.push(repair)
            if (step !== undefined || repair !== undefined) this.revision++
          }
          next.offset += end + 1
        }
      }
      next.size = stat.size
      next.mtimeMs = stat.mtimeMs
      this.kept.set(name, next)
      return length > 0
    } catch { return undefined }
  }
}
