import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { KnowledgeNote, RouteClass, Task } from '../../../shared/contract'
import { readJson, writeJson } from '../store'

const SOURCE_KINDS = ['match', 'excerpt', 'rule'] as const
const ROUTES: readonly RouteClass[] = ['local', 'own-vendor', 'paid-api', 'free']
const HISTORY_LIMIT = 8

type SourceKind = typeof SOURCE_KINDS[number]

export interface KnowledgeSource {
  scopeId: string
  id: string
  revision: string
  kind: SourceKind
}

export interface KnowledgeSourceSpan {
  start: number
  end: number
  source: KnowledgeSource
}

export const sourceRevision = ({ title, category, body }: KnowledgeNote): string =>
  createHash('sha256').update(JSON.stringify([title, category, body])).digest('hex')

export function recordSource(spans: KnowledgeSourceSpan[] | undefined, note: KnowledgeNote, kind: SourceKind, start: number, length: number): void {
  if (spans !== undefined && length > 0) spans.push({ start, end: start + length,
    source: { scopeId: note.scopeId, id: note.id, revision: sourceRevision(note), kind } })
}

export function fittedSources(original: string, fitted: string, spans: readonly KnowledgeSourceSpan[]): KnowledgeSource[] {
  // Context fitting keeps a prefix and may append an omission notice. It never promotes a coincidental heading inside a note.
  const max = Math.min(original.length, fitted.length)
  let kept = 0
  while (kept < max && original[kept] === fitted[kept]) kept++
  return spans.filter(span => span.end <= kept).map(span => span.source)
}

interface Receipt {
  runId: string
  attempt?: number
  routeClass?: RouteClass
  sources: KnowledgeSource[]
}

function receiptPath(dataDir: string, task: Task): string {
  const key = createHash('sha256').update(JSON.stringify([task.projectId, task.id])).digest('hex')
  return join(dataDir, 'knowledge-receipts', key + '.json')
}

function isReceipt(value: unknown): value is Receipt {
  if (typeof value !== 'object' || value === null) return false
  const { runId, attempt, routeClass, sources } = value as Partial<Receipt>
  return typeof runId === 'string' && runId.length > 0 &&
    (attempt === undefined || (Number.isSafeInteger(attempt) && attempt > 0)) &&
    (routeClass === undefined || ROUTES.includes(routeClass)) &&
    Array.isArray(sources) && sources.length > 0 && sources.every(source =>
      source && typeof source.scopeId === 'string' && typeof source.id === 'string' &&
      typeof source.revision === 'string' && /^[a-f0-9]{64}$/.test(source.revision) && SOURCE_KINDS.includes(source.kind))
}

function readHistory(path: string): Receipt[] {
  const saved = readJson(path, undefined)
  if (saved === undefined) return []
  if (isReceipt(saved) && !('version' in saved)) return [saved]
  if (typeof saved === 'object' && saved !== null && 'version' in saved && saved.version === 2 &&
      'receipts' in saved && Array.isArray(saved.receipts) && saved.receipts.every(isReceipt)) {
    return saved.receipts.slice(-HISTORY_LIMIT)
  }
  throw new Error('Invalid Knowledge receipt history.')
}

export function readKnowledgeReceipts(dataDir: string, task: Task): Receipt[] {
  try {
    return readHistory(receiptPath(dataDir, task))
  } catch {
    // An unreadable receipt must not open access to a source.
    return []
  }
}

export function writeKnowledgeReceipt(dataDir: string, task: Task, routeClass: RouteClass | undefined, sources: KnowledgeSource[]): void {
  if (!task.attempt || sources.length === 0) return
  const { runId, runNumber } = task.attempt
  const path = receiptPath(dataDir, task)
  const previous = readHistory(path)
  if (previous.some(receipt => receipt.runId === runId)) return
  const receipt: Receipt = { runId, attempt: runNumber, routeClass, sources }
  writeJson(path, { version: 2, receipts: [...previous, receipt].slice(-HISTORY_LIMIT) })
}
