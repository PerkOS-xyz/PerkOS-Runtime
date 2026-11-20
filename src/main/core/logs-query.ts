import { addAbortListener } from 'node:events'
import { AT_THE_WINDOW, type Asking } from '../../shared/initiator'
import type { Context } from '@deepseek-ai/cordis'
import { logLevels, logTimeBounds, normalizeNodeLoadCpu, type LogPage, type LogQuery, type LogResults, type LogEntry } from '../../shared/logs'
import { PAGE_BYTES, pageLimit } from './journal-read'
import { redact } from './log'

export function journalFilter(value: unknown = {}): LogQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid journal filter.')
  const fields = ['from', 'to', 'level', 'eventPrefix', 'projectId', 'taskId', 'taskCode', 'task', 'attemptId', 'agentId', 'text', 'cursor']
  for (const [key, item] of Object.entries(value)) {
    const valid = fields.includes(key) ? typeof item === 'string' || key === 'cursor' && item === null
      : key === 'positions' || key === 'manifest' ? typeof item === 'boolean'
      : key === 'limit' ? typeof item === 'number' && Number.isInteger(item) && item >= 1 && item <= 2000
      : key === 'eventPrefixes' && Array.isArray(item) && item.every(each => typeof each === 'string')
    if (!valid) throw new Error(`Invalid journal filter ${key}.`)
  }
  const filter = value as LogQuery
  if (filter.level !== undefined && !logLevels.includes(filter.level)) throw new Error('Invalid journal level.')
  logTimeBounds(filter)
  return filter
}

export async function localJournal(ctx: Context, value: unknown = {}): Promise<LogPage> {
  const filter = journalFilter(value)
  const log = ctx.get('log')
  if (!log) throw new Error('Journal unavailable')
  const page = await log.query(filter, filter.positions)
  return { ...page, entries: page.entries.map(entry => normalizeNodeLoadCpu(redact(entry) as LogEntry)), ...(filter.manifest ? { files: await log.auditFiles() } : {}) }
}

export function journalComputers(value: unknown = 'all'): 'all' | string[] {
  if (value === 'all') return value
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw new Error('Choose computers by ID or all.')
  return value
}

export async function queryAll(ctx: Context, value: unknown = {}, targets?: unknown, asking: Asking = AT_THE_WINDOW, signal?: AbortSignal): Promise<LogResults> {
  const filter = journalFilter(value)
  const computers = journalComputers(targets)
  const self = ctx.nodes.self()
  const known = [self, ...ctx.nodes.list()]
  let previous: Record<string, string | null> | undefined
  if (filter.cursor) {
    try {
      previous = JSON.parse(Buffer.from(filter.cursor, 'base64url').toString())
      if (!previous || Array.isArray(previous) || typeof previous !== 'object' || Object.values(previous).some(v => v !== null && typeof v !== 'string')) throw new Error()
    } catch { throw new Error('Invalid journal cursor.') }
  }
  const ids = previous ? Object.keys(previous) : [...new Set(computers === 'all' ? known.map(node => node.id) : computers)]
  const pages = await Promise.all(ids.map(async id => {
    const status = { id, name: known.find(node => node.id === id)?.name ?? id, answered: false, truncated: false }
    if (previous?.[id] === null) return { status: { ...status, answered: true }, page: { entries: [], truncated: false, cursor: null } as LogPage }
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: Disposable | undefined
    try {
      signal?.throwIfAborted()
      const request = { ...filter, cursor: previous?.[id] ?? null, positions: true }
      const page = await Promise.race([
        id === self.id ? localJournal(ctx, request) : ctx.nodes.call(id, 'logs.query', [request], asking) as Promise<LogPage>,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Journal request timed out after 15 seconds.')), 15_000)
          if (signal !== undefined) abort = addAbortListener(signal, () => reject(signal.reason))
        }),
      ])
      if (!page || !Array.isArray(page.entries) || !Array.isArray(page.positions)
        || !page.entries.every(entry => typeof entry?.ts === 'string' && Number.isFinite(Date.parse(entry.ts)) && typeof entry.event === 'string')
        || page.positions.length !== page.entries.length || !page.positions.every(position => typeof position === 'string')
        || typeof page.truncated !== 'boolean' || page.cursor !== null && typeof page.cursor !== 'string'
        || page.entries.length > 0 && typeof page.start !== 'string'
        || filter.manifest && !Array.isArray(page.files)) throw new Error('Invalid journal response')
      return { status: { ...status, answered: true, truncated: page.truncated }, page }
    } catch (error) {
      return { status: { ...status, error: error instanceof Error ? error.message : String(error) }, page: undefined }
    } finally { clearTimeout(timer); abort?.[Symbol.dispose]() }
  }))
  const merged = pages.flatMap((source, index) => (source.page?.entries ?? []).map(entry => ({ entry: normalizeNodeLoadCpu(redact(entry) as LogEntry), index })))
    .sort((a, b) => b.entry.ts.localeCompare(a.entry.ts) || a.index - b.index)
  const counts = pages.map(() => 0)
  const entries: LogEntry[] = []
  let bytes = 0
  for (const { entry, index } of merged) {
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (entries.length >= pageLimit(filter.limit) || bytes + size > PAGE_BYTES) break
    entries.push(entry)
    counts[index] = counts[index]! + 1
    bytes += size
  }
  const next: Record<string, string | null> = {}
  for (const [index, { status, page }] of pages.entries()) {
    const count = counts[index]!
    if (!page) next[status.id] = previous?.[status.id] ?? ''
    else if (count === page.entries.length) next[status.id] = page.cursor
    else if (count > 0) next[status.id] = page.positions![count - 1]!
    else next[status.id] = page.start ?? null
    status.truncated = status.answered && next[status.id] !== null
  }
  const hasMore = pages.some(({ status }) => status.answered && next[status.id] !== null)
  return {
    entries,
    computers: pages.map(source => source.status),
    cursor: hasMore ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
    ...(filter.manifest ? { files: pages.flatMap(({ status, page }) => (page?.files ?? []).map(file => ({ ...file, computer: status.id }))) } : {}),
  }
}
