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
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { type Context, Service } from '@deepseek-ai/cordis'
import { type RepairStep, repairStepOf } from '../../shared/self-repair'
import { firstDone, heldTime } from '../../shared/recap'
import { projectScope, scopeProject, TASK } from './board'
import { READ_CACHE_MS } from '../../shared/read-cache'
import type { Oplog } from './oplog'
import type {} from './db'
import type { StatDone, StatFacts, StatReview, StatStep, StatStepName, StatTaskState } from '../../shared/stats'
import { activityStats, type ActivityReview } from '../../shared/activity-stats'
import { causeOf } from './health'
import type {} from './bots'
import type {} from './log'
import type {} from './nodes'
import type { Projects } from './projects'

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
interface CachedFacts { facts: StatFacts; revision: number; sampledAt: number }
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

export interface StatsRequest {
  range: FactsRange
  revision: number
  self: { id: string; name: string }
  agents: StatFacts['agents']
}

type StatsSource = { projects: Pick<Projects, 'list' | 'task' | 'reviews' | 'board'>; oplog?: Pick<Oplog, 'history'> }
export type StatsWorker = (options: WorkerOptions) => Worker
export type StatsReply = { id: number; facts: StatFacts } | { id: number; error: unknown }

export class Stats extends Service {
  static readonly inject = ['projects', 'nodes', 'bots', 'db']

  private readonly answers = new Map<string, { pending: Promise<StatFacts>; checkedAt?: number }>()
  private readonly requests = new Map<number, { resolve: (facts: StatFacts) => void; reject: (error: unknown) => void }>()
  private worker?: Worker
  private disposed = false
  private nextId = 0
  private revision = 0
  private readonly memoryReader: StatsReader | undefined
  private readonly databaseFile: string | null

  constructor(ctx: Context, private readonly config: { dataDir: string; worker?: StatsWorker }) {
    super(ctx, 'stats')
    this.databaseFile = ctx.db.database.location()
    if (this.databaseFile === null) this.memoryReader = new StatsReader(config.dataDir)
    const changed = (): void => { this.revision++ }
    ctx.on('oplog/changed', scope => { if (scopeProject(scope) !== undefined) changed() })
    ctx.on('projects/changed', changed)
    ctx.on('bots/changed', changed)
    ctx.on('nodes/renamed', changed)
    ctx.effect(() => async () => {
      this.disposed = true
      if (this.worker !== undefined) await this.worker.terminate()
    })
  }

  facts(range: FactsRange): Promise<StatFacts> {
    const key = rangeKey(range)
    const cached = this.answers.get(key)
    if (cached !== undefined && (cached.checkedAt === undefined || Date.now() - cached.checkedAt < READ_CACHE_MS)) return cached.pending

    const pending = Promise.resolve().then(() => {
      if (this.disposed) throw new Error('Statistics are shutting down.')
      this.ctx.get('log')?.flush()
      const { id, name } = this.ctx.nodes.self()
      const request: StatsRequest = {
        range, revision: this.revision, self: { id, name },
        agents: this.ctx.bots.list().map(bot => ({ id: bot.id, name: bot.name })),
      }
      if (this.memoryReader !== undefined) return this.memoryReader.facts(request, () => ({ projects: this.ctx.projects, oplog: this.ctx.get('oplog') }))
      return this.send(request)
    })
    const entry: NonNullable<typeof cached> = { pending }
    this.answers.delete(key)
    this.answers.set(key, entry)
    void pending.then(() => {
      entry.checkedAt = Date.now()
      if (this.answers.size <= MAX_CACHED_RANGES) return
      for (const [oldKey, oldEntry] of this.answers) {
        if (oldEntry.checkedAt === undefined) continue
        this.answers.delete(oldKey)
        break
      }
    }, () => { this.answers.delete(key) })
    return pending
  }

  private send(request: StatsRequest): Promise<StatFacts> {
    const worker = this.worker ?? this.startWorker()
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject })
      try { worker.postMessage({ id, request }) }
      catch (error) { this.requests.delete(id); reject(error) }
    })
  }

  private startWorker(): Worker {
    const options: WorkerOptions = { workerData: { dataDir: this.config.dataDir, databaseFile: this.databaseFile } }
    const worker = this.config.worker?.(options)
      ?? new Worker(new URL('./stats-worker.ts', import.meta.url), { ...options, execArgv: ['--import', 'tsx'] })
    this.worker = worker
    worker.on('message', (reply: StatsReply) => {
      const request = this.requests.get(reply.id)
      if (request === undefined) return
      this.requests.delete(reply.id)
      if ('facts' in reply) request.resolve(reply.facts)
      else request.reject(reply.error)
    })
    const failed = (error: Error): void => {
      if (this.worker !== worker) return
      this.worker = undefined
      for (const request of this.requests.values()) request.reject(error)
      this.requests.clear()
    }
    worker.on('error', failed)
    worker.on('exit', code => failed(new Error(`Statistics worker exited (${code}).`)))
    return worker
  }
}

function rangeKey(range: FactsRange): string {
  return JSON.stringify([range.from, range.to, range.projectId, range.todayFrom])
}

/** Incremental journal reader and range calculations, run by the statistics worker. */
export class StatsReader {
  private readonly dir: string
  private readonly kept = new Map<string, Kept>()
  private readonly answers = new Map<string, CachedFacts>()
  private revision = 0
  private sourceRevision = -1
  private unreadKey = ''
  private coldMs = 0
  private journalFrom: number | undefined

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'logs')
  }

  facts({ range, revision, self, agents }: StatsRequest, source: () => StatsSource): StatFacts {
    const key = rangeKey(range)
    const cached = this.answers.get(key)
    if (this.sourceRevision !== revision) {
      this.sourceRevision = revision
      this.revision++
    }
    const began = performance.now()
    const { dayMs, unread } = this.refresh()
    const readMs = performance.now() - began
    const sampledAt = Date.now()
    // Held time can grow while the requested range still extends into the future.
    if (cached !== undefined && cached.revision === this.revision && cached.sampledAt >= range.to) return cached.facts
    const facts = this.collect(range, unread, readMs, dayMs, sampledAt, source(), self, agents)
    this.answers.delete(key)
    this.answers.set(key, { facts, revision: this.revision, sampledAt })
    if (this.answers.size > MAX_CACHED_RANGES) {
      const oldest = this.answers.keys().next()
      if (!oldest.done) this.answers.delete(oldest.value)
    }
    return facts
  }

  private collect({ from, to, projectId, todayFrom }: FactsRange, unread: Array<number | ''>, readMs: number, dayMs: number, now: number, { projects: source, oplog }: StatsSource, self: StatsRequest['self'], agents: StatFacts['agents']): StatFacts {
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
        if (!onBoard.has(step.taskId)) onBoard.set(step.taskId, source.task(step.taskId)?.projectId)
        // The board no longer has the task: the check is left out, even when other lines of the task remain.
        const board = onBoard.get(step.taskId)
        if (board === undefined) continue
        resolved.push({ ...step, projectId: projectOf.get(step.taskId) ?? board })
      } else resolved.push(step)
    }

    // The whole journal of every task that has a step in the range, so a start before the range still pairs.
    const inRange = new Set<string>()
    for (const step of resolved) if (step.at >= from && step.at <= to && (projectId === undefined || step.projectId === projectId)) inRange.add(step.taskId)

    const projects = source.list()
    const reviews: StatReview[] = []
    const activityReviews: ActivityReview[] = []
    for (const project of projects) {
      if (projectId !== undefined && project.id !== projectId) continue
      for (const record of source.reviews(project.id)) {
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
      const task = source.task(taskId)
      if (task === undefined) continue
      tasks.push({ taskId, status: task.status, ...(task.dispatchState === undefined ? {} : { dispatchState: task.dispatchState }), ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode }), ...(task.code === undefined || task.code === '' ? {} : { code: task.code }) })
    }

    // Tasks that went to Done in the range and are still Done, from the shared status history: it holds what the
    // journal only writes since task.done existed, and what a computer that is now offline did.
    const done: StatDone[] = []
    if (oplog !== undefined) {
      for (const project of projects) {
        if (projectId !== undefined && project.id !== projectId) continue
        const board = new Map(source.board(project.id).map(task => [task.id, task]))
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

    return {
      nodeId: self.id, nodeName: self.name, from, to,
      projects: projects.map(project => ({ id: project.id, name: project.name, ...(project.review === undefined ? {} : { review: project.review }) })),
      agents,
      steps: own, reviews, tasks, repairs, done, held,
      ...(this.journalFrom === undefined ? {} : { journalFrom: this.journalFrom }),
      ...(todayFrom === undefined ? {} : {
        activity: activityStats(self.id, { from, to, todayFrom },
          projects.filter(project => projectId === undefined || project.id === projectId).flatMap(project => source.board(project.id)),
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
