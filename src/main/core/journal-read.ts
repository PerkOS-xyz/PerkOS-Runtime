import { open, readdir } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { logLevels, logTimeBounds, type JournalFile, type LogEntry, type LogPage, type LogQuery } from '../../shared/logs'

export const journalName = /^\d{4}-\d{2}-\d{2}\.jsonl$/
export const PAGE_BYTES = 1024 * 1024
export const journalDay = 86400_000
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
async function* reverseLines(path: string, before?: number) {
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
        if (size > 0 && size < PAGE_BYTES) {
          yield { line: Buffer.concat([chunk.subarray(i + 1, boundary), ...fragments.reverse()]).toString(), end: lineEnd, before: start + i }
        }
        fragments = []
        size = 0
        boundary = i
        lineEnd = start + i
      }
      size += boundary
      if (size < PAGE_BYTES && boundary) fragments.push(chunk.subarray(0, boundary))
      end = start
    }
    if (size > 0 && size < PAGE_BYTES) yield { line: Buffer.concat(fragments.reverse()).toString(), end: lineEnd, before: 0 }
  } finally { await file.close() }
}

export async function readJournal(dir: string, filter: LogQuery, protect: (entry: LogEntry) => LogEntry, includePositions: boolean): Promise<LogPage> {
  const entries: LogEntry[] = []
  const positions: string[] = []
  let start: string | undefined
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
    for await (const { line, end, before } of reverseLines(join(dir, name), name === resumeFile ? Number(offset) : undefined)) {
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
        return { entries, truncated: true, cursor: name + ':' + end, ...(includePositions ? { positions, start } : {}) }
      }
      entries.push(clean)
      if (includePositions) {
        start ??= name + ':' + end
        positions.push(name + ':' + before)
      }
      bytes += size
      if (entries.length === limit) {
        const cursor = before > 0 ? name + ':' + before : files[index + 1] ? name + ':0' : null
        return { entries, truncated: cursor !== null, cursor, ...(includePositions ? { positions, start } : {}) }
      }
    }
  }
  return { entries, truncated: false, cursor: null, ...(includePositions ? { positions, start } : {}) }
}

export async function* journalLines(path: string) {
  const input = createReadStream(path)
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) yield { line, entry: parse(line) }
  } finally {
    lines.close()
    input.destroy()
  }
}

export async function journalFiles(dir: string): Promise<JournalFile[]> {
  const files: JournalFile[] = []
  for (const file of (await readdir(dir)).filter(name => journalName.test(name)).sort()) {
    let firstTime: string | null = null
    let lastTime: string | null = null
    try {
      for await (const { line, entry } of journalLines(join(dir, file))) {
        if (!line.trim()) continue
        if (!entry) throw new Error('Damaged line')
        if (firstTime === null || entry.ts < firstTime) firstTime = entry.ts
        if (lastTime === null || entry.ts > lastTime) lastTime = entry.ts
      }
    } catch (error) { throw new Error('Cannot read journal ' + file, { cause: error }) }
    files.push({ file, firstTime, lastTime })
  }
  return files
}
