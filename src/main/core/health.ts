/**
 * The `health` service: Sparky notices when the same failure keeps coming
 * back on this computer, which no single task shows.
 *
 * It watches this computer's event log. When one cause crosses its limit in
 * an hour (no reviewer reachable 20 times, a vendor reading as signed out on
 * 3 reviews, or the same failure on 3 different tasks), Sparky tells the
 * person once per cause and app version, in each project this computer works
 * on. In a project whose repository is this app's own, it also adds a board
 * task with the evidence, so the agents fix the app and every computer gets
 * the fix with its next update. Every report is also kept on this computer
 * under `health/reports.jsonl`, without secrets or file contents.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Project } from '../../shared/contract'
import { projectScope } from './board'
import type { LogEntry } from './log'
import type {} from './coordinator'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './projects'

declare module '@deepseek-ai/cordis' {
  interface Context {
    health: Health
  }
}

export interface HealthConfig {
  dataDir: string
  /** The window failures are counted in, in milliseconds. */
  windowMs?: number
}

/** One kind of repeated failure and when it is worth a word. */
interface Rule {
  id: string
  /** The cause in this entry, or undefined when the entry is not this kind. */
  cause(entry: LogEntry): string | undefined
  /** How many entries, or different tasks, in the window. */
  limit: number
  /** Count different tasks instead of entries. */
  perTask?: boolean
  /** What the person reads. */
  text(computer: string, cause: string, count: number): string
  /** Whether it is a problem in the app worth a task in its own project. */
  appTask: boolean
}

/** Causes that pass by themselves and that Sparky moves on its own. */
const PASSING = /timed out|cancelled|stopped|interrupted|before the deadline|No reachable reviewer/i

function reasonOf(entry: LogEntry): string {
  const data = entry.data as Record<string, unknown> | null
  const reason = typeof data?.['reason'] === 'string' ? data['reason'] : entry.msg ?? ''
  return reason.trim()
}

/** The same failure with different numbers, ids or names is one cause. */
export function causeOf(reason: string): string {
  return reason.replace(/\b[0-9a-f]{7,40}\b/gi, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 160)
}

export const RULES: readonly Rule[] = [
  {
    id: 'no-reviewer',
    cause: entry => entry.event === 'reviewer.none_reachable' ? 'no reviewer reachable' : undefined,
    limit: 20,
    text: (computer, _cause, count) => `${computer} found no reviewer it could reach ${count} times in the last hour, so its tasks wait in Review. Link it to a computer that has a reviewer agent, or add a reviewer agent on it.`,
    appTask: false,
  },
  {
    id: 'signed-out',
    cause: entry => {
      if (entry.event !== 'review.failed') return undefined
      return /^Sign in to (.+?) to use your plan/.exec(reasonOf(entry))?.[1]
    },
    limit: 3,
    text: (computer, vendor, count) => `Reviews on ${computer} failed ${count} times in the last hour because ${vendor} read as signed out. Open Settings, Models, and press Test connection for ${vendor}; sign in again if it fails.`,
    appTask: true,
  },
  {
    id: 'repeated',
    cause: entry => {
      if (entry.event !== 'review.failed' || entry.taskId === null || entry.taskId === undefined) return undefined
      const reason = reasonOf(entry)
      return reason === '' || PASSING.test(reason) || /^Sign in to /.test(reason) ? undefined : causeOf(reason)
    },
    limit: 3,
    perTask: true,
    text: (computer, cause, count) => `The same failure stopped reviews of ${count} different tasks on ${computer} in the last hour: ${cause}`,
    appTask: true,
  },
]

export class Health extends Service {
  static readonly inject = ['projects', 'oplog', 'nodes']

  private readonly seen = new Map<string, Array<{ at: number; taskId?: string }>>()

  constructor(ctx: Context, private readonly config: HealthConfig) {
    super(ctx, 'health')
    ctx.on('log/entry', entry => { try { this.note(entry) } catch { /* Watching must never interrupt work. */ } })
  }

  private note(entry: LogEntry): void {
    if (entry.event.startsWith('health.')) return
    const now = Date.parse(entry.ts)
    const window = this.config.windowMs ?? 60 * 60_000
    for (const rule of RULES) {
      const cause = rule.cause(entry)
      if (cause === undefined) continue
      const key = `${rule.id}\0${cause}`
      const recent = [...(this.seen.get(key) ?? []), { at: now, ...(entry.taskId ? { taskId: entry.taskId } : {}) }].filter(each => now - each.at < window).slice(-200)
      this.seen.set(key, recent)
      const count = rule.perTask === true ? new Set(recent.map(each => each.taskId).filter(Boolean)).size : recent.length
      if (count >= rule.limit) this.report(rule, cause, count, recent)
    }
  }

  private report(rule: Rule, cause: string, count: number, recent: ReadonlyArray<{ taskId?: string }>): void {
    const self = this.ctx.nodes.self()
    const version = self.version ?? 'unknown'
    const signature = createHash('sha256').update(JSON.stringify([rule.id, cause, version, self.id])).digest('hex').slice(0, 16)
    const text = rule.text(self.name, cause, count)
    const projects = this.ctx.projects.list().filter(project => this.worksOn(project, self.id))
    let told = false
    for (const project of projects) {
      const scope = projectScope(project.id)
      if (this.ctx.oplog.get(scope, 'health', signature) !== undefined) continue
      this.ctx.oplog.write(scope, 'health', signature, { rule: rule.id, cause, computer: self.name, version, at: Date.now() })
      told = true
      if (rule.appTask && this.isApp(project)) {
        // One open task per cause: a new version must not file the same fix again.
        const name = `Fix a repeated failure: ${cause.slice(0, 70)}`.trim()
        if (this.ctx.projects.board(project.id).some(task => task.status !== 'Done' && task.name === name)) continue
        const tasks = [...new Set(recent.map(each => each.taskId).filter((id): id is string => id !== undefined))].map(id => this.ctx.projects.task(id)?.code ?? id).slice(0, 10)
        this.ctx.projects.createTask({
          projectId: project.id,
          ownerNode: self.id,
          priority: 'High',
          name,
          prompt: `Sparky found this on ${self.name} (version ${version}): ${text}\nTasks: ${tasks.join(', ') || 'none recorded'}.\nFind why it happens in the app, fix it, and add a test that fails before the fix. Look in the event log for ${rule.id === 'repeated' ? 'review.failed' : rule.id === 'signed-out' ? 'review.failed with a sign-in reason' : 'reviewer.none_reachable'} entries.`,
          acceptance: 'A test reproduces the failure and passes with the fix; `npm run typecheck` and `npm test` pass.',
        })
      } else this.ctx.get('coordinator')?.notify(project.id, text)
    }
    if (!told) return
    this.ctx.get('log')?.write('warn', `health.${rule.id}`, { msg: text, data: { cause, count, version } })
    try {
      const dir = join(this.config.dataDir, 'health')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      appendFileSync(join(dir, 'reports.jsonl'), JSON.stringify({ at: new Date().toISOString(), rule: rule.id, cause, count, computer: self.name, version }) + '\n', { mode: 0o600 })
    } catch { /* The report is also in the project. */ }
  }

  /** A project this computer does work for. */
  private worksOn(project: Project, self: string): boolean {
    return this.ctx.projects.board(project.id).some(task => task.ownerNode === self && task.status !== 'Done')
  }

  /** A project whose repository is this app's own, where its agents can fix the app. */
  private isApp(project: Project): boolean {
    const origin = this.ctx.nodes.updateOrigin.toLowerCase().replace(/\.git$/, '')
    if (origin === '') return false
    return this.ctx.projects.board(project.id).some(task => task.pushRepo !== undefined && (origin.endsWith(`/${task.pushRepo.toLowerCase()}`) || origin.endsWith(`:${task.pushRepo.toLowerCase()}`)))
  }
}
