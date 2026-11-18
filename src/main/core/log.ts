import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { looksSecret } from './knowledge/note'
import { type Initiator, initiatorText } from '../../shared/initiator'
import { ERROR_EVENT, type ErrorCode } from '../../shared/error-codes'

export const LOG_RETENTION = { days: 30, bytes: 200 * 1024 * 1024 }
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const ids = ['projectId', 'taskId', 'taskCode', 'runId', 'reviewId', 'pr', 'agentId'] as const
export type LogFields = Partial<Record<typeof ids[number], string | null>> & { msg?: string; data?: unknown; /** Who set the step going, when the caller knows. */ by?: Initiator | undefined }
export interface LogEntry extends Omit<LogFields, 'by'> { ts: string; level: LogLevel; event: string; nodeId: string; computer: string; /** Who set the step going (see `initiatorText`), or null when nobody is known. */ by: string | null }
export interface LogQuery { from?: string; to?: string; level?: LogLevel; eventPrefix?: string; taskCode?: string }

/** Sanitize recursively, including metadata. Never retain prompt or diff bodies. */
export function redact(value: unknown, key = '', seen = new Set<object>(), depth = 0): unknown {
  if (typeof value === 'string') {
    if (looksSecret(value) || /(?:bearer\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i.test(value)) return '[redacted]'
    if (/prompt|diff|patch/i.test(key) || value.length > 1000 || /^(@@|diff --git|\+\+\+)/m.test(value)) return `[omitted: ${value.length} characters]`
    return value
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value !== 'object') return null
  if (seen.has(value) || depth > 10) return '[omitted]'
  seen.add(value)
  if (value instanceof Error) return redact(value.message, key, seen, depth + 1)
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redact(item, key, seen, depth + 1))
  const result: Record<string, unknown> = {}
  for (const [name, item] of Object.entries(value).slice(0, 100)) {
    if (/key|token|authorization|password|secret|credential/i.test(name) || looksSecret(name)) continue
    result[name] = redact(item, name, seen, depth + 1)
  }
  return result
}

/** How long a line is counted instead of written again, and how often a run that lasts is summed up. */
export const FOLD_MS = 10 * 60_000
const FOLD_RUNS = 500
const MESSAGE_CHARS = 300

/** The first app frames of a stack: paths relative to the app, without Node's or a package's own code. */
export function appFrames(stack: string | undefined, limit = 3): Array<{ name: string; file: string; line: string }> {
  const frames: Array<{ name: string; file: string; line: string }> = []
  for (const raw of (stack ?? '').split('\n').slice(1)) {
    const found = /^\s*at (?:(.*?) \()?(.*?):(\d+):\d+\)?\s*$/.exec(raw)
    if (!found) continue
    const path = found[2]!.replace(/^file:\/\//, '').replace(/\\/g, '/')
    if (path.startsWith('node:') || path.includes('node_modules') || !path.includes('/')) continue
    const file = /^.*\/(?:src|out|dist)\//.test(path) ? path.replace(/^.*\/(src|out|dist)\//, '$1/') : path.replace(/^.*app\.asar\//, '').split('/').slice(-2).join('/')
    frames.push({ name: found[1] ?? '', file, line: found[3]! })
    if (frames.length >= limit) break
  }
  return frames
}

/** One fold run: the same line repeating, counted instead of written. */
interface Run { level: LogLevel; msg: string; text: string; ids: LogFields; event: string; first: number; last: number; since: number; count: number; extra: Record<string, unknown> }

declare module '@deepseek-ai/cordis' {
  interface Context { log: Log }
  interface Events {
    /** One journal line, already redacted, for watchers on this computer. */
    'log/entry'(entry: LogEntry): void
  }
}

/** Local JSON Lines journal. All public operations tolerate storage failures. */
export class Log extends Service {
  private pending: Array<{ day: string; line: string }> = []
  private readonly runs = new Map<string, Run>()
  private readonly dir: string
  constructor(ctx: Context, private readonly config: { dataDir: string; retention?: typeof LOG_RETENTION; now?: () => Date }) {
    super(ctx, 'log')
    this.dir = join(config.dataDir, 'logs')
    const timer = setInterval(() => this.flush(), 1000)
    timer.unref()
    ctx.effect(() => () => { clearInterval(timer); try { this.endRuns(true) } catch { /* Best effort. */ } this.flush() })
    this.flush()
  }
  /**
   * Journal an error the app survived, as `error.caught` with a stable code and the place it came from. At
   * `warn` when the failure is expected, like a dropped network. Keeps no arguments, prompts, notes or
   * environment: the message goes through `redact`, the stack is cut to three app frames. Never throws.
   * @param where - the module and function, such as `work.ts reviewTasks`.
   */
  error(code: ErrorCode, where: string, error: unknown, fields: Omit<LogFields, 'data' | 'msg'> & { expected?: boolean; /** Small plain facts to keep with the error, such as the view of a window error. Never arguments or contents. */ extra?: Record<string, unknown> } = {}): void {
    try {
      const { expected, extra, ...ids } = fields
      const real = error instanceof Error ? error : undefined
      const name = real?.name ?? (error === null ? 'null' : typeof error)
      const raw = real?.message ?? (typeof error === 'string' ? error : '')
      const message = String(redact(raw.slice(0, 2000))).slice(0, MESSAGE_CHARS)
      const frames = appFrames(real?.stack)
      const hashed = frames.length > 0 ? frames.map(frame => `${frame.name}@${frame.file}`).join('|') : `${code}|${where}|${name}`
      const stackHash = createHash('sha1').update(hashed).digest('hex').slice(0, 12)
      this.write(expected === true ? 'warn' : 'error', ERROR_EVENT, {
        ...ids, msg: `${code} at ${where}`,
        data: { ...extra, code, where, errorName: name, message, stackHash, frames: frames.map(frame => `${frame.name} ${frame.file}:${frame.line}`.trim()) },
      })
    } catch { /* Journalling an error must never cause one. */ }
  }
  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    try {
      const now = (this.config.now?.() ?? new Date()).getTime()
      // A task's own steps (`task.*`) are state changes that can come back after other steps, and are never folded.
      const folded = !event.endsWith('.repeated') && !event.startsWith('task.') && this.fold(now, level, event, fields)
      // A folded line still reaches the watchers on this computer, as it always did: only the file is spared.
      this.put(level, event, fields, now, !folded)
    } catch { /* Logging must never interrupt work. */ }
  }
  /** Count a line that repeats one written lately. @returns whether it was only counted. */
  private fold(now: number, level: LogLevel, event: string, fields: LogFields): boolean {
    const group = `${event}\0${fields.taskId ?? ''}\0${fields.reviewId ?? ''}`
    // Same line means same message and same data: a line that carries a different state is a different line.
    let dataKey = ''
    try { dataKey = fields.data === undefined ? '' : JSON.stringify(fields.data) ?? '' } catch { dataKey = String(Math.random()) }
    const msg = `${fields.msg ?? ''}\0${dataKey}`
    const run = this.runs.get(group)
    if (run !== undefined) {
      if (run.level === level && run.msg === msg && now - run.since < FOLD_MS) { run.count += 1; run.last = now; return true }
      // A different line, or ten minutes of the same one: the run so far is summed up.
      this.endRun(group, run, now)
    }
    if (this.runs.size >= FOLD_RUNS) this.endRuns(false, now)
    const data = typeof fields.data === 'object' && fields.data !== null ? fields.data as Record<string, unknown> : {}
    const extra: Record<string, unknown> = {}
    for (const key of ['code', 'where']) if (typeof data[key] === 'string') extra[key] = data[key]
    this.runs.set(group, { level, msg, text: fields.msg ?? '', ids: fields, event, first: now, last: now, since: now, count: 0, extra })
    return false
  }
  private endRun(group: string, run: Run, now: number): void {
    this.runs.delete(group)
    if (run.count === 0) return
    const { by: _by, data: _data, msg: _msg, ...ids } = run.ids
    this.put(run.level, `${run.event}.repeated`, { ...ids, msg: run.text, data: { ...run.extra, count: run.count, firstAt: new Date(run.first).toISOString(), lastAt: new Date(run.last).toISOString() } }, now)
  }
  /** Sum up the runs that stopped (nothing for ten minutes), or all of them. */
  private endRuns(all: boolean, now = (this.config.now?.() ?? new Date()).getTime()): void {
    for (const [group, run] of [...this.runs]) {
      if (all || now - run.last >= FOLD_MS) this.endRun(group, run, now)
      // A run that lasts is summed up every ten minutes, and goes on counting.
      else if (run.count > 0 && now - run.since >= FOLD_MS) { this.endRun(group, run, now); this.runs.set(group, { ...run, count: 0, first: now, since: now }) }
    }
  }
  private put(level: LogLevel, event: string, fields: LogFields, now: number, write = true): void {
    try {
      const ts = new Date(now).toISOString()
      const self = this.ctx.get('nodes')?.self()
      const entry: Record<string, unknown> = { ts, level, event, nodeId: self?.id ?? '', computer: self?.name ?? hostname(), msg: '', data: null }
      for (const id of ids) entry[id] = fields[id] ?? null
      entry.by = fields.by === undefined ? null : initiatorText(fields.by)
      entry.msg = fields.msg ?? ''
      entry.data = fields.data ?? null
      const clean = redact(entry) as LogEntry
      if (write) this.pending.push({ day: ts.slice(0, 10), line: JSON.stringify(clean) + '\n' })
      // A sum-up of repeats is not said again: its lines were each said when they came.
      if (!event.endsWith('.repeated')) this.ctx.emit('log/entry', clean)
      // Bound memory when a disk stays unavailable.
      if (this.pending.length > 2000) this.pending.shift()
    } catch { /* Logging must never interrupt work. */ }
  }
  flush(): void {
    try { this.endRuns(false) } catch { /* Folding is best effort. */ }
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      while (this.pending.length) {
        const day = this.pending[0]!.day
        const count = this.pending.findIndex(item => item.day !== day)
        const batch = this.pending.slice(0, count < 0 ? undefined : count)
        appendFileSync(join(this.dir, `${day}.jsonl`), batch.map(item => item.line).join(''), { mode: 0o600 })
        this.pending.splice(0, batch.length)
      }
      this.prune()
    } catch { /* Retain pending entries for the next flush. */ }
  }
  private files(): string[] { return readdirSync(this.dir).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort() }
  private prune(): void {
    const limit = this.config.retention ?? LOG_RETENTION
    const cutoff = (this.config.now?.() ?? new Date()).getTime() - limit.days * 86400_000
    const files = this.files().map(name => ({ name, size: statSync(join(this.dir, name)).size }))
    let bytes = files.reduce((sum, file) => sum + file.size, 0)
    for (const file of files) {
      if (Date.parse(file.name.slice(0, 10)) > cutoff && bytes <= limit.bytes) continue
      unlinkSync(join(this.dir, file.name))
      bytes -= file.size
    }
  }
  query(filter: LogQuery = {}): LogEntry[] {
    this.flush()
    const entries: LogEntry[] = []
    try {
      for (const name of this.files()) {
        const day = name.slice(0, 10)
        if ((filter.from && day < filter.from) || (filter.to && day > filter.to)) continue
        for (const line of readFileSync(join(this.dir, name), 'utf8').split('\n')) {
          try {
            const entry = JSON.parse(line) as LogEntry
            if (typeof entry.event !== 'string' || (filter.level && entry.level !== filter.level) || (filter.eventPrefix && !entry.event.startsWith(filter.eventPrefix)) || (filter.taskCode && entry.taskCode !== filter.taskCode)) continue
            entries.push(entry)
          } catch { /* Ignore incomplete or damaged lines. */ }
        }
      }
    } catch { /* Reads also tolerate unavailable storage. */ }
    return entries
  }

  /** Audit reads must identify every retained file and surface storage failures. */
  audit(): { entries: LogEntry[]; files: Array<{ file: string; firstTime: string | null; lastTime: string | null }> } {
    this.flush()
    if (this.pending.length) throw new Error('Journal writes could not be read from disk.')
    const entries: LogEntry[] = []
    const files = this.files().map(file => {
      const times: string[] = []
      for (const line of readFileSync(join(this.dir, file), 'utf8').split('\n')) {
        if (!line.trim()) continue
        const entry = JSON.parse(line) as LogEntry
        if (typeof entry.ts !== 'string' || typeof entry.event !== 'string') throw new Error(`Cannot read journal ${file}`)
        entries.push(entry)
        times.push(entry.ts)
      }
      times.sort()
      return { file, firstTime: times[0] ?? null, lastTime: times.at(-1) ?? null }
    })
    return { entries, files }
  }
}
