import { logTaskFields } from './attempt-journal'
import { isJournalEvent, type JournalEvent } from '../../shared/journal-events'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { looksSecret } from './knowledge/note'
import { initiatorText } from '../../shared/initiator'
import { ERROR_EVENT, type ErrorCode } from '../../shared/error-codes'
import { logIds, type LogEntry, type LogFields, type LogLevel, type LogPage, type LogQuery } from '../../shared/logs'
import { readJournal, journalFiles, journalLines } from './journal-read'
export type { LogEntry, LogFields, LogLevel, LogQuery } from '../../shared/logs'

export const LOG_RETENTION = { days: 30, bytes: 200 * 1024 * 1024 }

/** Recover a completed write when its companion marker could not be saved. */
function recorded(path: string, event: string, day?: string): boolean {
  if (!existsSync(path)) return false
  return readFileSync(path, 'utf8').split('\n').some(line => {
    try {
      const entry = JSON.parse(line) as LogEntry
      const data = entry.data as { day?: string } | null
      return entry.event === event && (day === undefined || data?.day === day)
    } catch { return false }
  })
}

function secretText(value: string): boolean {
  return looksSecret(value) || /(?:bearer\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i.test(value)
}

export function journalSummary(value: string): string {
  const summary = value.replace(/^\[omitted(?:: \d+ characters)?\]$/, '').slice(0, 300)
  return secretText(summary) || secretText(value.slice(0, 450)) ? '[redacted]' : summary
}

function numericTokenCounts(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([key, count]) => ['input', 'output', 'cached'].includes(key) && Number.isFinite(count))
}

/** Sanitize recursively, including metadata. Never retain prompt or diff bodies. */
export function redact(value: unknown, key = '', seen = new Set<object>(), depth = 0): unknown {
  if (typeof value === 'string') {
    if (secretText(value)) return '[redacted]'
    if (/^\[omitted: \d+ characters\]$/.test(value)) return value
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
    if (!Number.isFinite(item) && (name !== 'tokens' || !numericTokenCounts(item))
      && (/key|token|authorization|password|secret|credential/i.test(name) || looksSecret(name))) continue
    result[name] = redact(item, name, seen, depth + 1)
  }
  return result
}

/** How long a line is counted instead of written again, and how often a run that lasts is summed up. */
export const FOLD_MS = 10 * 60_000
const FOLD_EVENTS = new Set(['review.failed', 'merge.ready', 'merging', 'merge.blocked', 'error.caught'])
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

export function redactEntry(entry: LogEntry | Record<string, unknown>): LogEntry {
  const clean = redact(entry) as LogEntry
  if (entry.event === 'knowledge.sent') {
    const data = entry.data as { sourceCount?: unknown; titles?: unknown } | null | undefined
    const sourceCount = typeof data?.sourceCount === 'number' && Number.isSafeInteger(data.sourceCount) && data.sourceCount >= 0
      ? data.sourceCount : Array.isArray(data?.titles) ? data.titles.length : 0
    clean.data = { sourceCount }
  }
  if (entry.event === 'review.verdict' || entry.event === 'review.failed' || entry.event === 'review.cancelled') {
    const summary = (entry.data as { summary?: unknown } | null)?.summary
    if (typeof summary === 'string' && clean.data && typeof clean.data === 'object') Object.assign(clean.data, { summary: journalSummary(summary) })
  }
  // This event's key is a hash of a diagnostic, with a fixed format.
  if (entry.event === 'merge.checks_without' && clean.data && typeof clean.data === 'object') {
    const key = (entry.data as { key?: unknown } | null)?.key
    if (typeof key === 'string' && /^[0-9a-f]{16}$/.test(key)) Object.assign(clean.data, { key })
  }
  return clean
}

declare module '@deepseek-ai/cordis' {
  interface Context { log: Log }
  interface Events {
    /** One journal line, already redacted, for watchers on this computer. */
    'log/entry'(entry: LogEntry): void
  }
}

/** Local JSON Lines journal. Writes tolerate storage failures. */
export class Log extends Service {
  private pending: Array<{ day: string; line: string }> = []
  private readonly runs = new Map<string, Run>()
  private readonly dir: string
  private readonly sizes = new Map<string, number>()
  private summaryDay = ''
  constructor(ctx: Context, private readonly config: { dataDir: string; retention?: typeof LOG_RETENTION; now?: () => Date }) {
    super(ctx, 'log')
    this.dir = join(config.dataDir, 'logs')
    const timer = setInterval(() => this.flush(), 1000)
    timer.unref()
    const maintenance = setInterval(() => this.maintain(), 60_000)
    maintenance.unref()
    ctx.effect(() => () => { clearInterval(timer); clearInterval(maintenance); try { this.endRuns(true) } catch { /* Best effort. */ } this.flush() })
    this.maintain()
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
        // The message is part of the line's msg, so errors with different messages do not fold and the last one is kept.
        ...ids, msg: `${code} at ${where}${message ? `: ${message}` : ''}`,
        data: { ...extra, code, where, errorName: name, message, stackHash, frames: frames.map(frame => `${frame.name} ${frame.file}:${frame.line}`.trim()) },
      })
    } catch { /* Journalling an error must never cause one. */ }
  }
  write(level: LogLevel, event: JournalEvent, fields: LogFields = {}): void {
    try {
      const now = (this.config.now?.() ?? new Date()).getTime()
      try { if (event !== ERROR_EVENT) fields = logTaskFields(this.ctx, fields) } catch { /* Keep the event if the board is unavailable. */ }
      const reviewOutcome = event === 'review.failed' && typeof (fields.data as { round?: unknown } | undefined)?.round === 'number'
      const folded = !reviewOutcome && FOLD_EVENTS.has(event) && this.fold(now, level, event, fields)
      // A folded line still reaches the watchers on this computer, as it always did: only the file is spared.
      this.put(level, event, fields, now, !folded)
    } catch { /* Logging must never interrupt work. */ }
  }
  /** Count a line that repeats one written lately. @returns whether it was only counted. */
  private fold(now: number, level: LogLevel, event: JournalEvent, fields: LogFields): boolean {
    const group = `${event}\0${fields.taskId ?? ''}\0${fields.attemptId ?? ''}\0${fields.reviewId ?? ''}`
    // Some merge failures put their reason only in data. Keep distinct reasons in distinct folded runs.
    const detail = fields.data as { reason?: unknown; message?: unknown } | undefined
    const reason = detail?.reason ?? detail?.message ?? fields.data
    const msg = fields.msg || (event === 'merge.blocked' && typeof reason === 'string' ? reason : '')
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
    this.runs.set(group, { level, msg, text: msg, ids: fields, event, first: now, last: now, since: now, count: 0, extra })
    return false
  }
  private endRun(group: string, run: Run, now: number): void {
    this.runs.delete(group)
    if (run.count === 0) return
    const { by: _by, data: _data, msg: _msg, ...ids } = run.ids
    const event = `${run.event}.repeated`
    if (!isJournalEvent(event)) return
    this.put(run.level, event, { ...ids, msg: run.text, data: { ...run.extra, count: run.count, firstAt: new Date(run.first).toISOString(), lastAt: new Date(run.last).toISOString() } }, now)
  }
  /** Sum up the runs that stopped (nothing for ten minutes), or all of them. */
  private endRuns(all: boolean, now = (this.config.now?.() ?? new Date()).getTime()): void {
    for (const [group, run] of [...this.runs]) {
      if (all || now - run.last >= FOLD_MS) this.endRun(group, run, now)
      // A run that lasts is summed up every ten minutes, and goes on counting.
      else if (run.count > 0 && now - run.since >= FOLD_MS) { this.endRun(group, run, now); this.runs.set(group, { ...run, count: 0, first: now, since: now }) }
    }
  }
  private put(level: LogLevel, event: JournalEvent, fields: LogFields, now: number, write = true): void {
    try {
      const ts = new Date(now).toISOString()
      const self = this.ctx.get('nodes')?.self()
      const entry: Record<string, unknown> = { ts, level, event, nodeId: self?.id ?? '', computer: self?.name ?? hostname(), msg: '', data: null }
      for (const id of logIds) entry[id] = fields[id] ?? null
      entry.by = fields.by === undefined ? null : initiatorText(fields.by)
      entry.msg = fields.msg ?? ''
      entry.data = fields.data ?? null
      const clean = redactEntry(entry)
      if (write) this.pending.push({ day: ts.slice(0, 10), line: JSON.stringify(clean) + '\n' })
      // A sum-up of repeats is not said again: its lines were each said when they came.
      if (!event.endsWith('.repeated')) this.ctx.emit('log/entry', clean)
      // Bound memory when a disk stays unavailable.
      if (this.pending.length > 2000) this.pending.shift()
    } catch { /* Logging must never interrupt work. */ }
  }
  flush(): void {
    try { this.endRuns(false) } catch { /* Folding is best effort. */ }
    if (!this.pending.length) return
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      while (this.pending.length) {
        const day = this.pending[0]!.day
        const path = join(this.dir, `${day}.jsonl`)
        const marker = join(this.dir, `${day}.cap`)
        const item = this.pending[0]!
        let bytes = this.sizes.get(day) ?? (existsSync(path) ? statSync(path).size : 0)
        const entry = JSON.parse(item.line) as LogEntry
        if (bytes + Buffer.byteLength(item.line) > 25 * 1024 * 1024 && entry.event !== 'log.sizes' && (entry.level === 'debug' || entry.level === 'info')) {
          const dropped = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0
          if (!existsSync(marker) && !recorded(path, 'log.capped')) {
            const capped = JSON.stringify({ ...entry, level: 'warn', event: 'log.capped' satisfies JournalEvent, msg: 'Daily journal cap reached.', data: null }) + '\n'
            appendFileSync(path, capped, { mode: 0o600 })
            bytes += Buffer.byteLength(capped)
          }
          writeFileSync(marker, String(dropped + 1), { mode: 0o600 })
        } else {
          appendFileSync(path, item.line, { mode: 0o600 })
          bytes += Buffer.byteLength(item.line)
        }
        this.sizes.set(day, bytes)
        this.pending.shift()
      }
    } catch { /* Retain pending entries for the next flush. */ }
  }
  private maintain(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      this.flush()
      const now = this.config.now?.() ?? new Date()
      const today = now.toISOString().slice(0, 10)
      if (this.summaryDay !== today) {
        const day = new Date(Date.parse(today) - 86400_000).toISOString().slice(0, 10)
        const marker = join(this.dir, `${day}.sizes`)
        if (!existsSync(marker) && recorded(join(this.dir, `${today}.jsonl`), 'log.sizes', day)) {
          writeFileSync(marker, '', { mode: 0o600 })
        }
        if (!existsSync(marker)) {
          const path = join(this.dir, `${day}.jsonl`)
          const events = new Map<string, number>()
          let lines = 0
          let bytes = 0
          if (existsSync(path)) {
            const raw = readFileSync(path, 'utf8')
            bytes = Buffer.byteLength(raw)
            for (const line of raw.split('\n')) {
              if (!line) continue
              lines++
              try {
                const event = (JSON.parse(line) as LogEntry).event
                events.set(event, (events.get(event) ?? 0) + Buffer.byteLength(line) + 1)
              } catch { /* Count damaged lines in totals. */ }
            }
          }
          const cap = join(this.dir, `${day}.cap`)
          const dropped = existsSync(cap) ? Number(readFileSync(cap, 'utf8')) : 0
          this.write('info', 'log.sizes', { data: { day, bytes, lines, dropped, topEvents: [...events].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([event, bytes]) => ({ event, bytes })) } })
          this.flush()
          if (this.pending.length) return
          writeFileSync(marker, '', { mode: 0o600 })
        }
        this.summaryDay = today
      }
      this.prune()
    } catch { /* Maintenance retries on the next minute. */ }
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
      this.sizes.delete(file.name.slice(0, 10))
      for (const suffix of ['cap', 'sizes']) {
        const marker = join(this.dir, `${file.name.slice(0, 10)}.${suffix}`)
        if (existsSync(marker)) unlinkSync(marker)
      }
      bytes -= file.size
    }
  }
  /** Write the count of every run still going, so a reader of the journal sees repeats as they happen; the runs go on counting. */
  private sumUp(): void {
    try {
      const now = (this.config.now?.() ?? new Date()).getTime()
      for (const [group, run] of [...this.runs]) {
        if (run.count === 0) continue
        this.endRun(group, run, now)
        this.runs.set(group, { ...run, count: 0, first: now })
      }
    } catch { /* Folding is best effort. */ }
  }
  async query(filter: LogQuery = {}, positions = false): Promise<LogPage> {
    this.sumUp()
    this.flush()
    if (this.pending.length) throw new Error('Journal writes could not be read from disk.')
    return readJournal(this.dir, filter, redactEntry, positions)
  }

  /** Audit reads identify every retained file and surface storage failures. */
  async auditFiles() {
    this.flush()
    if (this.pending.length) throw new Error('Journal writes could not be read from disk.')
    const files = []
    for (const file of await journalFiles(this.dir)) {
      const times: string[] = []
      try {
        for await (const { line } of journalLines(join(this.dir, file), undefined, true)) {
          const entry = JSON.parse(line) as LogEntry
          if (typeof entry.ts !== 'string' || !Number.isFinite(Date.parse(entry.ts)) || typeof entry.event !== 'string') throw new Error()
          times.push(entry.ts)
        }
      } catch { throw new Error(`Cannot read journal ${file}`) }
      times.sort()
      files.push({ file, firstTime: times[0] ?? null, lastTime: times.at(-1) ?? null })
    }
    return files
  }
}
