import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { KnowledgeNote, RouteClass, Task } from '../../../shared/contract'
import { readJson, writeJson } from '../store'

type SourceKind = 'match' | 'excerpt' | 'rule'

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
  routeClass?: RouteClass
  sources: KnowledgeSource[]
}

function receiptPath(dataDir: string, task: Task): string {
  const key = createHash('sha256').update(JSON.stringify([task.projectId, task.id])).digest('hex')
  return join(dataDir, 'knowledge-receipts', key + '.json')
}

export function readKnowledgeReceipt(dataDir: string, task: Task): Receipt | undefined {
  if (!task.attempt) return
  try {
    const saved = readJson(receiptPath(dataDir, task), null) as Receipt | null
    if (saved?.runId === task.attempt.runId && Array.isArray(saved.sources)) return saved
  } catch {
    // A missing or unreadable receipt does not open access to any source.
  }
}

export function writeKnowledgeReceipt(dataDir: string, task: Task, routeClass: RouteClass | undefined, sources: KnowledgeSource[]): void {
  if (!task.attempt || sources.length === 0) return
  writeJson(receiptPath(dataDir, task), { runId: task.attempt.runId, routeClass, sources } satisfies Receipt)
}
