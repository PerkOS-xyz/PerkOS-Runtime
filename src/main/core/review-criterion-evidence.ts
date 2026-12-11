import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Task, TaskProof } from '../../shared/contract'
import { currentCapture, currentCheck, readReviewCheckReceipt, reviewCheckState, type ReviewArtifact, type ReviewCheckRef, type ReviewCheckState } from '../../shared/review-criterion-evidence'
import { gitReviewPatch } from './git-review-feedback'
import { reviewedTree } from './reviewer-merge'
import { field } from './json'
import { checkEvidenceDigest } from './proof'
import type { LogEntry } from '../../shared/logs'

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024
export const CAPTURE_UNAVAILABLE = 'This saved screenshot is unavailable.'
export const CHECK_RECEIPT_UNAVAILABLE = 'This saved check receipt is unavailable.'

function validCapture(bytes: Buffer, sha: string): boolean {
  return bytes.length >= 24 && bytes.length <= MAX_CAPTURE_BYTES
    && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && bytes.readUInt32BE(8) === 13 && bytes.readUInt32BE(12) === 0x49484452 // PNG's IHDR chunk.
    && createHash('sha256').update(bytes).digest('hex') === sha
}

export function verifiedCaptureData(data: unknown, sha: string): string {
  if (typeof data !== 'string' || data.length > Math.ceil(MAX_CAPTURE_BYTES / 3) * 4) throw new Error(CAPTURE_UNAVAILABLE)
  const bytes = Buffer.from(data, 'base64')
  if (!validCapture(bytes, sha)) throw new Error(CAPTURE_UNAVAILABLE)
  return bytes.toString('base64')
}

export async function readVerifiedCapture(dataDir: string, sha: string): Promise<Buffer> {
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error(CAPTURE_UNAVAILABLE)
  const file = await open(join(dataDir, 'proof-images', sha + '.png'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 24 || stat.size > MAX_CAPTURE_BYTES) throw new Error(CAPTURE_UNAVAILABLE)
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const png = bytes.subarray(0, size)
    if (size !== stat.size || !validCapture(png, sha)) throw new Error(CAPTURE_UNAVAILABLE)
    return png
  } finally { await file.close() }
}

export function artifactProof(task: Task, artifact: ReviewArtifact): TaskProof | undefined {
  if (artifact.kind === 'capture') return currentCapture(task, artifact.sha256)
  if (artifact.kind === 'check') return currentCheck(task, artifact.receipt)
}

function recordedReceipt(entry: LogEntry, proof: TaskProof, owner: string): boolean {
  return entry.event === 'check.finished' && entry.nodeId === owner && proof.executionReceipt !== undefined
    && field(entry.data, 'executionReceipt') === proof.executionReceipt && field(entry.data, 'evidenceDigest') === checkEvidenceDigest(proof)
}

/** Return the retained receipt metadata. Neither the command nor its private journal data leaves this computer. */
export async function savedReviewCheck(ctx: Context, taskId: string, projectId: string, attempt: number, ref: ReviewCheckRef) {
  const attemptId = `${taskId}:${attempt}`
  const log = await ctx.get('log')?.query({ eventPrefix: 'check.finished', taskId, projectId, attemptId, limit: 200 })
  const owner = ctx.nodes.self().id
  const entry = log?.entries.find(row => {
    const digest = field(row.data, 'evidenceDigest')
    return row.event === 'check.finished' && row.nodeId === owner && row.projectId === projectId && row.taskId === taskId
      && row.runId === ref.runId && row.attemptId === attemptId && field(row.data, 'executionReceipt') === ref.receipt
      && typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest)
  })
  if (entry === undefined) return undefined
  return readReviewCheckReceipt({
    status: field(entry.data, 'status'), finishedAt: Date.parse(entry.ts), durationMs: field(entry.data, 'durationMs'),
  })
}

function sameRecordedCheck(entry: LogEntry, proof: TaskProof, owner: string): boolean {
  return entry.event === 'check.finished' && entry.nodeId === owner && field(entry.data, 'command') === proof.command
    && field(entry.data, 'label') === proof.label.slice(0, 60) && field(entry.data, 'status') === proof.status
    && field(entry.data, 'tree') === proof.tree && field(entry.data, 'computer') === proof.computer
}

export async function reviewCheckStates(ctx: Context, task: Task): Promise<Array<ReviewCheckState | null>> {
  const proof = task.proof ?? []
  const states = proof.map(line => reviewCheckState(task, line) ?? null)
  const attempt = task.attempt
  if (attempt === undefined || !states.some(state => state === 'receipt' || state === 'recorded')) return states
  const owner = ctx.nodes.self().id
  const log = await ctx.get('log')?.query({ eventPrefixes: ['check.finished', 'task.started'], projectId: task.projectId, taskId: task.id, limit: 200 })
  if (!log) return states
  const exact = (entry: LogEntry) => entry.attemptId === attempt.attemptId && entry.runId === attempt.runId
  const start = log.entries.findLast(entry => entry.event === 'task.started' && entry.nodeId === owner && exact(entry))
  const startedAt = start === undefined ? undefined : Date.parse(start.ts)
  // Silent: An unreadable worktree cannot verify the recorded tree.
  const tree = task.worktree && states.includes('receipt') ? await reviewedTree(task.worktree).catch(() => undefined) : undefined
  return states.map((state, index) => {
    const line = proof[index]!
    if (state === 'recorded' && line.computer !== undefined && log.entries.some(entry =>
      exact(entry) && field(entry.data, 'proofSource') === 'peer' && sameRecordedCheck(entry, line, owner))) return 'peer'
    if (state === 'recorded' && startedAt !== undefined && line.at < startedAt && log.entries.some(entry => {
      const recordedAt = Date.parse(entry.ts)
      return !!entry.runId && !exact(entry) && sameRecordedCheck(entry, line, owner) && recordedAt >= line.at && recordedAt < startedAt
    })) return 'historical'
    if (state !== 'receipt') return state
    const records = log.entries.filter(entry => recordedReceipt(entry, line, owner))
    if (records.some(exact)) return !task.worktree || (line.tree !== undefined && line.tree === tree) ? 'verified' : 'unverified'
    return records.some(entry => entry.attemptId && entry.runId) ? 'historical' : 'unverified'
  })
}

export async function verifiedReviewArtifact(ctx: Context, task: Task, artifact: ReviewArtifact) {
  if (artifact.kind === 'diff') {
    const diff = await gitReviewPatch(task)
    if (diff?.reviewPatch?.id !== artifact.sha256) return undefined
    const file = diff.files.find(file => file.path === artifact.path && file.diff !== '')
    return file === undefined ? undefined : { label: artifact.path, file }
  }
  const attempt = task.attempt
  const proof = artifactProof(task, artifact)
  if (attempt === undefined || proof === undefined) return undefined
  const owner = ctx.nodes.self().id
  if (task.worktree && (proof.tree === undefined || (task.reviewTree !== undefined && proof.tree !== task.reviewTree)
    || await reviewedTree(task.worktree) !== proof.tree)) return undefined
  if (artifact.kind === 'capture') {
    if (proof.capture?.computer !== owner) return undefined
    await readVerifiedCapture(ctx.db.dataDir, artifact.sha256)
    return { label: proof.label }
  }
  const journal = await ctx.get('log')?.query({
    eventPrefix: 'check.finished', projectId: task.projectId, taskId: task.id, attemptId: attempt.attemptId, limit: 200,
  })
  if (!journal?.entries.some(entry => entry.runId === attempt.runId && recordedReceipt(entry, proof, owner))) return undefined
  return { label: `${proof.label} (${proof.status})` }
}
