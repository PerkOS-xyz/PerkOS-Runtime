import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { logLevels, logTimeBounds, type LogEntry, type LogPage, type LogQuery } from '../../shared/logs'

const journalName = /^\d{4}-\d{2}-\d{2}\.jsonl$/
export const PAGE_BYTES = 1024 * 1024
const journalDay = 86400_000
export function pageLimit(limit?: number): number {
  return Math.max(1, Math.min(2000, typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : 200))
}

function parse(line: string): LogEntry | undefined {
  try {
    const entry = JSON.parse(line) as LogEntry
    if (typeof entry?.event === 'string' && typeof entry.ts === 'string' && Number.isFinite(Date.parse(entry.ts))) return entry
  } catch { /* A damaged line does not stop an ordinary read. */ }
  return undefined
}

/** Stream backwards in bounded chunks. Offsets are stable when new entries are appended. */
export async function* journalLines(path: string, before?: number, includeLarge = true) {
  const file = await open(path, 'r')
  try {
    let end = Math.min(before ?? Infinity, (await file.stat()).size)
    let lineEnd = end
    let fragments: Buffer[] = []
    let size = 0
    while (end > 0) {
      const start = Math.max(0, end - 64 * 1024)
      const chunk = Buffer.allocUnsafe(end - start)
      const { bytesRead } = await file.read(chunk, 0, chunk.length, start)
      let boundary = bytesRead
      for (let i = bytesRead - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue
        size += boundary - i - 1
        if (size > 0 && (includeLarge || size < PAGE_BYTES)) {
          yield { line: Buffer.concat([chunk.subarray(i + 1, boundary), ...fragments.reverse()]).toString(), end: lineEnd, before: start + i }
        }
        fragments = []
        size = 0
        boundary = i
        lineEnd = start + i
      }
      size += boundary
      if ((includeLarge || size < PAGE_BYTES) && boundary) fragments.push(chunk.subarray(0, boundary))
      end = start
    }
    if (size > 0 && (includeLarge || size < PAGE_BYTES)) yield { line: Buffer.concat(fragments.reverse()).toString(), end: lineEnd, before: 0 }
  } finally { await file.close() }
}

export async function readJournal(dir: string, filter: LogQuery, protect: (entry: LogEntry) => LogEntry, positions = false): Promise<LogPage> {
  const entries: LogEntry[] = []
  const offsets: string[] = []
  let start: string | null = null
  const page = (truncated: boolean, cursor: string | null): LogPage => ({ entries, truncated, cursor, ...(positions ? { positions: offsets, start } : {}) })
  let bytes = 0
  const limit = pageLimit(filter.limit)
  const { from, to } = logTimeBounds(filter)
  const prefixes = filter.eventPrefixes ?? (filter.eventPrefix ? [filter.eventPrefix] : [])
  const minimum = filter.level === undefined ? 0 : logLevels.indexOf(filter.level)
  const term = filter.text?.toLowerCase()
  const [resumeFile, offset, extra] = filter.cursor?.split(':') ?? []
  if (filter.cursor && (!resumeFile || !journalName.test(resumeFile) || !/^\d+$/.test(offset ?? '') || !Number.isSafeInteger(Number(offset)) || extra !== undefined)) throw new Error('Invalid journal cursor.')
  const files = (await readdir(dir)).filter(name => {
    if (!journalName.test(name) || (resumeFile && name > resumeFile)) return false
    const day = Date.parse(name.slice(0, 10))
    return day <= to && day + journalDay > from
  }).sort().reverse()
  for (const [index, name] of files.entries()) {
    for await (const { line, end, before } of journalLines(join(dir, name), name === resumeFile ? Number(offset) : undefined, false)) {
      const entry = parse(line)
      if (!entry) continue
      const at = Date.parse(entry.ts)
      if (at < from || at > to || logLevels.indexOf(entry.level) < minimum) continue
      if (prefixes.length && !prefixes.some(prefix => entry.event.startsWith(prefix))) continue
      if (filter.task && filter.task !== entry.taskId && filter.task !== entry.taskCode) continue
      if ((['projectId', 'taskId', 'taskCode', 'agentId', 'attemptId'] as const).some(id => filter[id] !== undefined && filter[id] !== entry[id])) continue
      const clean = protect(entry)
      if (term && !(typeof clean.msg === 'string' && clean.msg.toLowerCase().includes(term))) continue
      const size = Buffer.byteLength(JSON.stringify(clean)) + 1
      if (bytes + size > PAGE_BYTES) {
        if (!entries.length) continue
        return page(true, name + ':' + end)
      }
      start ??= name + ':' + end
      offsets.push(name + ':' + before)
      entries.push(clean)
      bytes += size
      if (entries.length === limit) {
        const cursor = before > 0 ? name + ':' + before : files[index + 1] ? name + ':0' : null
        return page(cursor !== null, cursor)
      }
    }
  }
  return page(false, null)
}

export async function journalFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => journalName.test(name)).sort()
}
