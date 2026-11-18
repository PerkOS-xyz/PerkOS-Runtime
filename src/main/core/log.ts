import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { looksSecret } from './knowledge/note'
import { initiatorText } from '../../shared/initiator'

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

function redactEntry(entry: LogEntry | Record<string, unknown>): LogEntry {
  const clean = redact(entry) as LogEntry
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
    ctx.effect(() => () => { clearInterval(timer); clearInterval(maintenance); this.flush() })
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
      const clean = redactEntry(entry)
      this.pending.push({ day: ts.slice(0, 10), line: JSON.stringify(clean) + '\n' })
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
        const path = join(this.dir, `${day}.jsonl`)
        const marker = join(this.dir, `${day}.cap`)
        const item = this.pending[0]!
        let bytes = this.sizes.get(day) ?? (existsSync(path) ? statSync(path).size : 0)
        const entry = JSON.parse(item.line) as LogEntry
        if (bytes + Buffer.byteLength(item.line) > 25 * 1024 * 1024 && entry.event !== 'log.sizes' && (entry.level === 'debug' || entry.level === 'info')) {
          const dropped = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0
          if (!existsSync(marker) && !recorded(path, 'log.capped')) {
            const capped = JSON.stringify({ ...entry, level: 'warn', event: 'log.capped', msg: 'Daily journal cap reached.', data: null }) + '\n'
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
  async query(filter: LogQuery = {}, positions = false): Promise<LogPage> {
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
