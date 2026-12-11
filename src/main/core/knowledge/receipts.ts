import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { KnowledgeNote, ReviewRecord, RouteClass, Task } from '../../../shared/contract'
import { readJson, writeJson } from '../store'

const SOURCE_KINDS = ['match', 'excerpt', 'rule'] as const
const ROUTES: readonly RouteClass[] = ['local', 'own-vendor', 'paid-api', 'free']
const HISTORY_LIMIT = 8
export const OWNER_OPEN_REVIEW_RULES = 'owner-open-v1'

type SourceKind = typeof SOURCE_KINDS[number]

export interface KnowledgeSource {
  scopeId: string
  id: string
  revision: string
  kind: SourceKind
}

export interface TaskChatOwner {
  taskId: string
  nodeId: string
  counter?: number
}

export interface ChatSourceReceipt {
  route?: RouteClass
  projectId?: string
  projectOnly?: boolean
  projectsInContext?: readonly string[]
  folder?: true
  taskOwner?: TaskChatOwner
  sources: KnowledgeSource[]
}

export interface KnowledgeSourceSpan {
  start: number
  end: number
  source: KnowledgeSource
}

export function reviewRuleData(prompt: string): { rules?: string; rulesPrivacy?: string } | undefined {
  const data = prompt.split('\n\n').findLast(part => part.startsWith('{'))
  if (data === undefined) return
  try {
    const { rules, rulesPrivacy } = JSON.parse(data) as { rules?: unknown; rulesPrivacy?: unknown }
    return { rules: typeof rules === 'string' ? rules : undefined, rulesPrivacy: typeof rulesPrivacy === 'string' ? rulesPrivacy : undefined }
  } catch { return undefined }
}

export function reviewRuleDigest(record: ReviewRecord, rules: string): string {
  return createHash('sha256').update(JSON.stringify([
    OWNER_OPEN_REVIEW_RULES, record.projectId, record.taskId, record.id, record.round, record.source,
    record.attempt?.runId, record.nodeId, record.agentId, rules,
  ])).digest('hex')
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

interface ReviewerReceipt extends Receipt {
  attempt: number
  reviewId: string
  round: number
  nodeId: string
  agentId: string
  part?: { index: number; total: number }
  offeredDigest?: string
  ownerCounter?: number
  queuedAt?: number
}

function receiptPath(dataDir: string, task: Task, kind?: 'reviewer' | 'remote-reviewer'): string {
  const key = createHash('sha256').update(JSON.stringify(kind ? [task.projectId, task.id, kind] : [task.projectId, task.id])).digest('hex')
  return join(dataDir, 'knowledge-receipts', key + '.json')
}

function isReceipt(value: unknown): value is Receipt {
  if (typeof value !== 'object' || value === null) return false
  const { runId, attempt, routeClass, sources } = value as Partial<Receipt>
  return typeof runId === 'string' && runId.length > 0 &&
    (attempt === undefined || (Number.isSafeInteger(attempt) && attempt > 0)) &&
    (routeClass === undefined || ROUTES.includes(routeClass)) &&
    Array.isArray(sources) && sources.length > 0 && sources.every(isKnowledgeSource)
}

export function isKnowledgeSource(value: unknown): value is KnowledgeSource {
  if (typeof value !== 'object' || value === null) return false
  const { scopeId, id, revision, kind } = value as Partial<KnowledgeSource>
  return typeof scopeId === 'string' && typeof id === 'string' &&
    typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) && kind !== undefined && SOURCE_KINDS.includes(kind)
}

function isReviewerReceipt(value: unknown): value is ReviewerReceipt {
  if (!isReceipt(value)) return false
  const { attempt, reviewId, round, nodeId, agentId, part, offeredDigest, ownerCounter, queuedAt } = value as Partial<ReviewerReceipt>
  return attempt !== undefined && typeof reviewId === 'string' && typeof nodeId === 'string' && typeof agentId === 'string' &&
    typeof round === 'number' && Number.isSafeInteger(round) && round > 0 &&
    (offeredDigest === undefined || (typeof offeredDigest === 'string' && /^[a-f0-9]{64}$/.test(offeredDigest))) &&
    (ownerCounter === undefined || Number.isSafeInteger(ownerCounter)) &&
    (queuedAt === undefined || Number.isFinite(queuedAt)) &&
    (part === undefined || (part !== null && Number.isSafeInteger(part.index) && Number.isSafeInteger(part.total) && part.index > 0 && part.index <= part.total))
}

function readHistory<T extends Receipt>(path: string, isEntry: (value: unknown) => value is T): T[] {
  const saved = readJson(path, undefined)
  if (saved === undefined) return []
  if (isEntry(saved) && !('version' in saved)) return [saved]
  if (typeof saved === 'object' && saved !== null && 'version' in saved && saved.version === 2 &&
      'receipts' in saved && Array.isArray(saved.receipts) && saved.receipts.every(isEntry)) {
    return saved.receipts.slice(-HISTORY_LIMIT)
  }
  throw new Error('Invalid Knowledge receipt history.')
}

export function readKnowledgeReceipts(dataDir: string, task: Task): Receipt[] {
  try {
    return readHistory(receiptPath(dataDir, task), isReceipt)
  } catch {
    // An unreadable receipt must not open access to a source.
    return []
  }
}

export function writeKnowledgeReceipt(dataDir: string, task: Task, routeClass: RouteClass | undefined, sources: KnowledgeSource[]): void {
  if (!task.attempt || sources.length === 0) return
  const { runId, runNumber } = task.attempt
  const path = receiptPath(dataDir, task)
  const previous = readHistory(path, isReceipt)
  if (previous.some(receipt => receipt.runId === runId)) return
  const receipt: Receipt = { runId, attempt: runNumber, routeClass, sources }
  writeJson(path, { version: 2, receipts: [...previous, receipt].slice(-HISTORY_LIMIT) })
}

export function readReviewerReceipts(dataDir: string, task: Task, remote = false): ReviewerReceipt[] {
  try {
    return readHistory(receiptPath(dataDir, task, remote ? 'remote-reviewer' : 'reviewer'), isReviewerReceipt)
  } catch {
    return []
  }
}

export function writeReviewerReceipt(dataDir: string, task: Task, record: ReviewRecord, routeClass: RouteClass | undefined,
  sources: KnowledgeSource[], offeredDigest?: string): void {
  if (!record.attempt || sources.length === 0) return
  const path = receiptPath(dataDir, task, offeredDigest === undefined ? 'reviewer' : 'remote-reviewer')
  const previous = readHistory(path, isReviewerReceipt)
  const { id: reviewId, round, nodeId, agentId, part } = record
  if (previous.some(receipt => receipt.reviewId === reviewId && receipt.nodeId === nodeId && receipt.agentId === agentId)) return
  const { runId, runNumber: attempt } = record.attempt
  const receipt: ReviewerReceipt = {
    runId, attempt, routeClass, sources, reviewId, round, nodeId, agentId, offeredDigest,
    ownerCounter: task.ownerCounter, queuedAt: record.createdAt,
    ...(part === undefined ? {} : { part: { index: part.index, total: part.total } }),
  }
  writeJson(path, { version: 2, receipts: [...previous, receipt].slice(-HISTORY_LIMIT) })
}
