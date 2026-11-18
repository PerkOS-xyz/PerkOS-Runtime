import type { Context } from '@deepseek-ai/cordis'
import { type Asking, BY_ITSELF } from '../../shared/initiator'
import { logTimeBounds, type JournalFile, type LogComputer, type LogEntry, type LogPage, type LogQuery, type LogResults } from '../../shared/logs'
import { redact } from './log'
import { PAGE_BYTES, pageLimit } from './journal-read'

export async function localJournal(ctx: Context, filter: LogQuery, positions = false, manifest = false): Promise<LogPage> {
  const log = ctx.get('log')
  if (!log) throw new Error('Journal unavailable')
  const page = await log.query(filter, positions)
  return manifest ? { ...page, files: await log.auditFiles() } : page
}

async function withinDeadline<T>(work: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('The computer did not answer within 15 seconds.')), 15_000)
    })])
  } finally { clearTimeout(timeout) }
}

type Resume = [id: string, cursor: string | null, status: LogComputer]
type JournalResults = LogResults & { files: Array<JournalFile & { computer: string }> }

export async function queryAll(ctx: Context, filter: LogQuery = {}, computers: 'all' | string[] = 'all', asking: Asking = BY_ITSELF, manifest = false): Promise<JournalResults> {
  logTimeBounds(filter)
  const self = ctx.nodes.self()
  const linked = ctx.nodes.list()
  const ids = computers === 'all' ? [self.id, ...linked.map(node => node.id)] : [...new Set(computers)]
  let previous: Resume[] = []
  if (filter.cursor) {
    try {
      previous = JSON.parse(Buffer.from(filter.cursor, 'base64url').toString()) as Resume[]
      if (!Array.isArray(previous) || !previous.every(item => Array.isArray(item) && (item[1] === null || typeof item[1] === 'string') && item[2]?.id === item[0])) throw new Error()
    } catch { throw new Error('Invalid journal cursor.') }
  }
  const files: JournalResults['files'] = []
  const pages = await Promise.all(ids.map(async id => {
    const name = id === self.id ? self.name : linked.find(node => node.id === id)?.name ?? id
    const old = previous.find(item => item[0] === id)
    const status: LogComputer = { id, name, answered: true, truncated: false, error: null }
    if (old?.[1] === null) return { status: old[2], page: undefined, start: null }
    const start = old?.[1]
    try {
      const request = { ...filter, cursor: start }
      const page = id === self.id
        ? await localJournal(ctx, request, true, manifest)
        : await withinDeadline(ctx.nodes.call(id, 'logs.query', [{ ...request, positions: true, ...(manifest ? { manifest } : {}) }], asking)) as LogPage
      if (!Array.isArray(page?.entries) || (page.truncated && !page.cursor) || (manifest && !Array.isArray(page.files))) throw new Error('Invalid journal response.')
      status.truncated = page.truncated
      return { status, page, start }
    } catch (error) {
      status.answered = false
      status.error = redact(error instanceof Error ? error.message : String(error)) as string
      return { status, page: undefined, start: null }
    }
  }))
  for (const { status, page } of pages) for (const file of page?.files ?? []) files.push({ computer: status.id, ...file })
  const candidates = pages.flatMap(({ page, status }, source) => (page?.entries ?? []).map((entry, index) => ({ entry, id: status.id, source, index })))
    .sort((a, b) => Date.parse(b.entry.ts) - Date.parse(a.entry.ts) || a.id.localeCompare(b.id) || a.index - b.index)
  const used = pages.map(() => 0)
  const entries: LogEntry[] = []
  const limit = pageLimit(filter.limit)
  let bytes = 0
  for (const { entry, id, source } of candidates) {
    const clean = redact({ ...entry, nodeId: id, computer: entry.computer || pages[source]!.status.name }) as LogEntry
    const size = Buffer.byteLength(JSON.stringify(clean)) + 1
    if (entries.length && bytes + size > PAGE_BYTES) break
    entries.push(clean)
    bytes += size
    const count = ++used[source]!
    const page = pages[source]!.page!
    // Once a truncated source runs out, its next entry could precede any other source's remainder.
    if (entries.length === limit || (page.truncated && count === page.entries.length)) break
  }
  const resume: Resume[] = pages.map(({ status, page, start }, source) => {
    const count = used[source]!
    if (!page) return [status.id, null, status]
    const next = count === page.entries.length ? page.cursor : count === 0 ? page.start ?? start ?? '' : page.positions?.[count - 1] ?? null
    status.truncated = next !== null
    return [status.id, next, status]
  })
  return {
    entries, files, computers: pages.map(({ status }) => status),
    cursor: resume.some(([, cursor]) => cursor !== null) ? Buffer.from(JSON.stringify(resume)).toString('base64url') : null,
  }
}
