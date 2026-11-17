import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { looksSecret } from './knowledge/note'
import { type Initiator, initiatorText } from '../../shared/initiator'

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
  private readonly dir: string
  constructor(ctx: Context, private readonly config: { dataDir: string; retention?: typeof LOG_RETENTION; now?: () => Date }) {
    super(ctx, 'log')
    this.dir = join(config.dataDir, 'logs')
    const timer = setInterval(() => this.flush(), 1000)
    timer.unref()
    ctx.effect(() => () => { clearInterval(timer); this.flush() })
    this.flush()
  }
  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    try {
      const ts = (this.config.now?.() ?? new Date()).toISOString()
      const self = this.ctx.get('nodes')?.self()
      const entry: Record<string, unknown> = { ts, level, event, nodeId: self?.id ?? '', computer: self?.name ?? hostname(), msg: '', data: null }
      for (const id of ids) entry[id] = fields[id] ?? null
      entry.by = fields.by === undefined ? null : initiatorText(fields.by)
      entry.msg = fields.msg ?? ''
      entry.data = fields.data ?? null
      const clean = redact(entry) as LogEntry
      this.pending.push({ day: ts.slice(0, 10), line: JSON.stringify(clean) + '\n' })
      this.ctx.emit('log/entry', clean)
      // Bound memory when a disk stays unavailable.
      if (this.pending.length > 2000) this.pending.shift()
    } catch { /* Logging must never interrupt work. */ }
  }
  flush(): void {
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
