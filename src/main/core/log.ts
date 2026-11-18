import { readFile, stat } from 'node:fs/promises'
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { looksSecret } from './knowledge/note'
import { initiatorText } from '../../shared/initiator'

import { logIds, type JournalFile, type LogEntry, type LogFields, type LogLevel, type LogPage, type LogQuery } from '../../shared/logs'
import { journalDay, journalFiles, journalLines, journalName, readJournal } from './journal-read'
export type { LogEntry, LogFields, LogLevel, LogQuery } from '../../shared/logs'

export const LOG_RETENTION = { days: 30, bytes: 200 * 1024 * 1024 }
const DAY_CAP = 25 * 1024 * 1024

/** Sanitize recursively, including metadata. Never retain prompt or diff bodies. */
export function redact(value: unknown, key = '', seen = new Set<object>(), depth = 0): unknown {
  if (typeof value === 'string') {
    if (looksSecret(value) || /(?:bearer\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i.test(value)) return '[redacted]'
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
    if (/key|token|authorization|password|secret|credential/i.test(name) || looksSecret(name)) continue
    result[name] = redact(item, name, seen, depth + 1)
  }
  return result
}

declare module '@deepseek-ai/cordis' {
  interface Context { log: Log }
  interface Events {
    /** One journal line, already redacted, for watchers on this computer. */
    'log/entry'(entry: LogEntry): void
  }
}

/** Local JSON Lines journal. All public operations tolerate storage failures. */
export class Log extends Service {
  private pending: Array<{ day: string; line: string; level: LogLevel }> = []
  private sizeDay = ''
  private sizeJob?: Promise<void>
  private readonly capped = new Map<string, boolean>()
  private readonly dir: string
  constructor(ctx: Context, private readonly config: { dataDir: string; retention?: typeof LOG_RETENTION; now?: () => Date }) {
    super(ctx, 'log')
    this.dir = join(config.dataDir, 'logs')
    const flushTimer = setInterval(() => this.maintain(), 1000)
    const pruneTimer = setInterval(() => this.prune(), 60_000)
    flushTimer.unref()
    pruneTimer.unref()
    ctx.effect(() => async () => {
      clearInterval(flushTimer)
      clearInterval(pruneTimer)
      await this.sizeJob
      this.flush()
    })
    this.prune()
    this.maintain()
  }
  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    try {
      const ts = (this.config.now?.() ?? new Date()).toISOString()
      const self = this.ctx.get('nodes')?.self()
      const entry: Record<string, unknown> = { ts, level, event, nodeId: self?.id ?? '', computer: self?.name ?? hostname(), msg: '', data: null }
      for (const id of logIds) entry[id] = fields[id] ?? null
      if (fields.attemptId !== undefined) entry.attemptId = fields.attemptId
      entry.by = fields.by === undefined ? null : initiatorText(fields.by)
      entry.msg = fields.msg ?? ''
      entry.data = fields.data ?? null
      const clean = redact(entry) as LogEntry
      this.pending.push({ day: ts.slice(0, 10), line: JSON.stringify(clean) + '\n', level })
      this.ctx.emit('log/entry', clean)
      // Bound memory when a disk stays unavailable.
      if (this.pending.length > 2000) this.pending.shift()
    } catch { /* Logging must never interrupt work. */ }
  }
  flush(): void {
    if (!this.pending.length) return
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      while (this.pending.length) {
        const day = this.pending[0]!.day
        const count = this.pending.findIndex(item => item.day !== day)
        const batch = this.pending.slice(0, count < 0 ? undefined : count)
        const path = join(this.dir, `${day}.jsonl`)
        const marker = path + '.capped'
        const wasCapped = this.capped.get(day) ?? Boolean(statSync(marker, { throwIfNoEntry: false }))
        let capped = wasCapped
        let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
        let dropped = 0
        const lines = batch.flatMap(item => {
          const bytes = Buffer.byteLength(item.line)
          if ((item.level === 'debug' || item.level === 'info') && (capped || size + bytes > DAY_CAP)) {
            capped = true
            dropped++
            return []
          }
          size += bytes
          return [item.line]
        })
        if (capped && !wasCapped) {
          const { ts, nodeId, computer } = JSON.parse(batch.at(-1)!.line) as LogEntry
          lines.push(JSON.stringify({ ts, nodeId, computer, level: 'warn', event: 'log.capped', by: null, msg: 'Journal size cap reached', data: { day, bytes: DAY_CAP, dropped } }) + '\n')
        }
        if (lines.length) appendFileSync(path, lines.join(''), { mode: 0o600 })
        this.pending.splice(0, batch.length)
        this.capped.set(day, capped)
        if (dropped) appendFileSync(marker, String(dropped) + '\n', { mode: 0o600 })
      }
    } catch { /* Retain pending entries for the next flush. */ }
  }
  private maintain(): void {
    this.flush()
    const now = this.config.now?.() ?? new Date()
    const today = now.toISOString().slice(0, 10)
    if (today !== this.sizeDay && !this.sizeJob) {
      this.sizeDay = today
      this.sizeJob = this.recordSizes(now).catch(() => {}).finally(() => { this.sizeJob = undefined })
    }
  }

  private async recordSizes(now: Date): Promise<void> {
    const today = now.toISOString().slice(0, 10)
    const day = new Date(now.getTime() - journalDay).toISOString().slice(0, 10)
    const saved = await this.query({ from: today, eventPrefix: 'log.sizes', limit: 1 })
    if (saved.entries.length) return
    const totals = new Map<string, number>()
    let lines = 0
    const path = join(this.dir, `${day}.jsonl`)
    let bytes = 0
    try {
      bytes = (await stat(path)).size
      for await (const { line, entry } of journalLines(path)) {
        const size = Buffer.byteLength(line) + 1
        lines++
        if (entry) totals.set(entry.event, (totals.get(entry.event) ?? 0) + size)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const counts = await readFile(path + '.capped', 'utf8').catch(() => '')
    const dropped = counts.split('\n').reduce((sum, count) => sum + (Number(count) || 0), 0)
    if ((this.config.now?.() ?? new Date()).toISOString().slice(0, 10) !== today) return
    this.write('warn', 'log.sizes', { data: { day, bytes, lines, dropped, topEvents: [...totals].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([event, bytes]) => ({ event, bytes })) } })
  }

  private prune(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const limit = this.config.retention ?? LOG_RETENTION
      const cutoff = (this.config.now?.() ?? new Date()).getTime() - limit.days * journalDay
      const files = readdirSync(this.dir).filter(name => journalName.test(name)).sort().map(name => ({ name, size: statSync(join(this.dir, name)).size }))
      let bytes = files.reduce((sum, file) => sum + file.size, 0)
      for (const file of files) {
        if (Date.parse(file.name.slice(0, 10)) > cutoff && bytes <= limit.bytes) continue
        unlinkSync(join(this.dir, file.name))
        const day = file.name.slice(0, 10)
        this.capped.delete(day)
        try { unlinkSync(join(this.dir, file.name + '.capped')) } catch { /* No marker for this day. */ }
        bytes -= file.size
      }
    } catch { /* Retry at the next pruning interval. */ }
  }
  async query(filter: LogQuery = {}, positions = false): Promise<LogPage> {
    this.flush()
    if (this.pending.length) throw new Error('Journal writes could not be read from disk.')
    return readJournal(this.dir, filter, entry => redact(entry) as LogEntry, positions)
  }

  auditFiles(): Promise<JournalFile[]> {
    return journalFiles(this.dir)
  }
}
