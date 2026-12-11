import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { RouteClass } from '../../shared/contract'
import { personalDataMatches, type PersonalData } from '../../shared/knowledge-scan'

const labels: Record<PersonalData, string> = {
  'person name': 'PERSON',
  'email address': 'EMAIL',
  'phone number': 'PHONE',
  'wallet address': 'WALLET',
  'government ID': 'ID',
  'street address': 'ADDRESS',
  amount: 'AMOUNT',
}
const placeholder = /\[(?:PERSON|EMAIL|PHONE|WALLET|ID|ADDRESS|AMOUNT|TEXT)_\d+\]/g
type PlaceholderCounts = Map<string, number>
type ScannedFile = { stamp: string; counts?: PlaceholderCounts }
type FileScan = { files: Map<string, ScannedFile>; incomplete: boolean }
type FileNotice = { text: string; found: boolean }
const MAX_ENTRIES = 12_000
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_SCAN_BYTES = 64 * 1024 * 1024
const SKIP_DIRECTORIES = new Set(['.git', '.perkos', 'node_modules'])
const INCOMPLETE_SCAN = 'PerkOS could not check every changed workspace file for knowledge placeholders. Check the changed files before using them.'

const identity = (info: BigIntStats) => `${info.dev}:${info.ino}`
const stamp = (info: BigIntStats) => `${identity(info)}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`

const missing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT'

async function filePlaceholders(file: string, info: BigIntStats, tokens: ReadonlySet<string>, maxLength: number,
  signal?: AbortSignal): Promise<PlaceholderCounts | undefined> {
  if (await realpath(file) !== file || signal?.aborted) return undefined
  const counts: PlaceholderCounts = new Map()
  if (info.size === 0n) return counts
  const count = (text: string): void => {
    for (const [token] of text.matchAll(placeholder)) {
      if (tokens.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  }
  let tail = ''
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || stamp(opened) !== stamp(info) || await realpath(file) !== file) return undefined
    for await (const chunk of handle.createReadStream({ encoding: 'utf8', end: Number(info.size) - 1, autoClose: false, signal })) {
      const text = tail + chunk
      // A placeholder can straddle two stream chunks.
      const bracket = text.lastIndexOf('[')
      const end = bracket >= 0 && text.length - bracket < maxLength ? bracket : text.length
      count(text.slice(0, end))
      tail = text.slice(end)
    }
    count(tail)
    return stamp(await handle.stat({ bigint: true })) === stamp(info) ? counts : undefined
  } finally {
    await handle.close()
  }
}

async function workspacePlaceholders(folder: string, root: BigIntStats, tokens: ReadonlySet<string>, before?: FileScan,
  signal?: AbortSignal): Promise<FileScan> {
  const scan: FileScan = { files: new Map(), incomplete: false }
  const maxLength = Math.max(...Array.from(tokens, token => token.length))
  let entriesLeft = MAX_ENTRIES
  let bytesLeft = MAX_SCAN_BYTES
  const visit = async (prefix: string): Promise<void> => {
    if (signal?.aborted) return
    if (entriesLeft === 0) {
      scan.incomplete = true
      return
    }
    const directory = join(folder, prefix)
    try {
      const info = await lstat(directory, { bigint: true })
      if (!info.isDirectory() || info.dev !== root.dev || await realpath(directory) !== directory) {
        scan.incomplete = true
        return
      }
      const entries = await opendir(directory)
      for await (const entry of entries) {
        if (signal?.aborted) return
        if (entriesLeft === 0) {
          scan.incomplete = true
          return
        }
        entriesLeft -= 1
        const name = entry.name.toLowerCase()
        if (name === '.git' || (entry.isDirectory() && SKIP_DIRECTORIES.has(name))) continue
        const path = prefix ? prefix + '/' + entry.name : entry.name
        if (entry.isDirectory()) await visit(path)
        else if (entry.isFile()) {
          try {
            const file = join(folder, path)
            const info = await lstat(file, { bigint: true })
            if (!info.isFile()) continue
            const previous = before?.files.get(path)
            const fileStamp = stamp(info)
            if (previous?.stamp === fileStamp) {
              scan.files.set(path, previous)
              continue
            }
            const state: ScannedFile = { stamp: fileStamp }
            scan.files.set(path, state)
            if (info.dev === root.dev && info.nlink === 1n && info.size <= BigInt(Math.min(bytesLeft, MAX_FILE_BYTES))) {
              bytesLeft -= Number(info.size)
              const counts = await filePlaceholders(file, info, tokens, maxLength, signal)
              if (counts !== undefined) state.counts = counts
            }
            if (before && state.counts === undefined) scan.incomplete = true
          } catch (error) { if (!missing(error) && !signal?.aborted) scan.incomplete = true }
        }
      }
    } catch (error) { if (!missing(error) && !signal?.aborted) scan.incomplete = true }
  }
  try {
    const current = await lstat(folder, { bigint: true })
    if (current.isDirectory() && identity(current) === identity(root)) await visit('')
    else scan.incomplete = true
  } catch { scan.incomplete = true }
  return scan
}

/** One model turn owns this map. Pass only masked text to the model and restore only display text. */
export class KnowledgeSanitizer {
  #values = new Map<string, string>()
  #tokens = new Map<string, string>()
  #counts = new Map<string, number>()
  #firstIndex: number

  constructor(firstIndex = 1) {
    this.#firstIndex = firstIndex
  }

  private token(label: string, value: string): string {
    const existing = this.#tokens.get(value)
    if (existing !== undefined) return existing
    const count = (this.#counts.get(label) ?? this.#firstIndex - 1) + 1
    this.#counts.set(label, count)
    const token = '[' + label + '_' + count + ']'
    this.#tokens.set(value, token)
    this.#values.set(token, value)
    return token
  }

  mask(text: string, onReplacement?: (start: number, end: number, length: number) => void): string {
    const spans = personalDataMatches(text).map(({ kind, start, end }) => ({ label: labels[kind], start, end }))
    // Existing placeholder-shaped note text must stay distinct from tokens issued in this turn.
    for (const { index, 0: match } of text.matchAll(placeholder)) {
      spans.push({ label: 'TEXT', start: index, end: index + match.length })
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end)
    const merged: typeof spans = []
    for (const span of spans) {
      const previous = merged.at(-1)
      if (previous !== undefined && span.start < previous.end) previous.end = Math.max(previous.end, span.end)
      else merged.push(span)
    }
    let end = 0
    let masked = ''
    for (const span of merged) {
      const token = this.token(span.label, text.slice(span.start, span.end))
      onReplacement?.(span.start, span.end, token.length)
      masked += text.slice(end, span.start) + token
      end = span.end
    }
    return masked + text.slice(end)
  }

  restore(answer: string): string {
    return answer.replace(placeholder, token => this.#values.get(token) ?? token)
  }

  fileInstruction(): string {
    return this.#values.size === 0 ? '' : 'Use knowledge placeholders only in your reply. Keep them out of files.'
  }

  /** Compare file contents around the turn. Neither scanning nor reporting uses the original values. */
  async watchFiles(folder: string, signal?: AbortSignal): Promise<(() => Promise<FileNotice | undefined>) | undefined> {
    if (this.#values.size === 0 || signal?.aborted) return
    const incomplete = (): FileNotice => ({ text: INCOMPLETE_SCAN, found: false })
    let root: string
    let rootInfo: BigIntStats
    try {
      root = await realpath(folder)
      rootInfo = await lstat(root, { bigint: true })
    } catch { return () => Promise.resolve(this.#values.size > 0 ? incomplete() : undefined) }
    const before = await workspacePlaceholders(root, rootInfo, new Set(this.#values.keys()), undefined, signal)
    return async () => {
      if (this.#values.size === 0) return
      // Silent: An unavailable or changed folder is already reported as an incomplete inspection.
      if (await realpath(folder).catch(() => undefined) !== root) return incomplete()
      const after = await workspacePlaceholders(root, rootInfo, new Set(this.#values.keys()), before)
      const paths: string[] = []
      let uncertain = before.incomplete || after.incomplete
      for (const [path, file] of after.files) {
        const previous = before.files.get(path)
        if (file.stamp === previous?.stamp || !file.counts?.size) continue
        if (previous && previous.counts === undefined) {
          uncertain = true
          continue
        }
        if ([...file.counts].some(([token, count]) => count > (previous?.counts?.get(token) ?? 0))) paths.push(path)
      }
      if (paths.length === 0) return uncertain ? incomplete() : undefined
      const allValues = [...this.#values.values()]
      const listed = paths.sort().slice(0, 8).map(path =>
        allValues.some(value => path.includes(value)) ? 'a file with a hidden name' : JSON.stringify(path)).join(', ')
      const more = paths.length > 8 ? ` and ${paths.length - 8} more` : ''
      const text = `The agent wrote knowledge placeholders into ${listed}${more}. PerkOS left the files as written. Remove the placeholders before using the files.`
      return { text: uncertain ? text + ' ' + INCOMPLETE_SCAN : text, found: true }
    }
  }

  /** Forget values for notes that were shortened or dropped before dispatch. */
  retain(prompt: string): number {
    const sent = new Set(Array.from(prompt.matchAll(placeholder), match => match[0]))
    let personalValues = 0
    for (const token of this.#values.keys()) {
      if (!sent.has(token)) this.#values.delete(token)
      else if (!token.startsWith('[TEXT_')) personalValues++
    }
    this.#tokens.clear()
    this.#counts.clear()
    return personalValues
  }

  clear(): void {
    this.#values.clear()
    this.#tokens.clear()
    this.#counts.clear()
  }
}

/** A project opt-in also masks the Open knowledge allowed on an unresolved route. */
export function knowledgeSanitizer(route: RouteClass | undefined, enabled = false, firstIndex?: number): KnowledgeSanitizer | undefined {
  return enabled && route !== 'local' ? new KnowledgeSanitizer(firstIndex) : undefined
}

export function maskedKnowledgeNotice(count: number): string {
  return 'Personal values masked: ' + count
}
