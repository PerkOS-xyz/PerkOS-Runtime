import type { Task, TaskProof } from './contract'
import { isDeliveryPath } from './folder-delivery'
import { reviewDeliveryRevision } from './review'

export const REVIEW_CRITERION_CAPTURE = 'tasks.reviewCriterionCapture'
export const REVIEW_CRITERION_CHECK = 'tasks.reviewCriterionCheck'
export const REVIEW_CRITERION_DIFF = 'tasks.reviewCriterionDiff'
export const REVIEW_DIFF_MAX_BYTES = 200_000
export const LINK_REVIEW_CRITERION_EVIDENCE = 'tasks.linkReviewCriterionEvidence'
export const REVIEW_EVIDENCE_HISTORY = 5
export const REVIEW_EVIDENCE_LIMIT = 10

export type ReviewArtifact =
  | { kind: 'check'; receipt: string }
  | { kind: 'capture'; sha256: string }
  | { kind: 'diff'; path: string; sha256: string }

export interface ReviewCriterionEvidenceLink {
  line: number
  criterion: string
  criterionHash: string
  label: string
  artifact: ReviewArtifact
  captureComputer?: string
  checkComputer?: string
  savedDiff?: SavedReviewDiff
}

export interface ReviewCriterionEvidence {
  runId: string
  attempt: number
  revision: string
  links: ReviewCriterionEvidenceLink[]
}

const sha256 = /^[a-f0-9]{64}$/

interface ReviewCriterionRef {
  runId: string
  revision: string
  line: number
  criterionHash: string
}

export interface ReviewCaptureRef extends ReviewCriterionRef {
  sha256: string
}

export interface ReviewCheckRef extends ReviewCriterionRef {
  receipt: string
}

export interface ReviewCheckReceipt {
  status: 'passed' | 'failed'
  finishedAt: number
  durationMs?: number
}

function readReviewCriterionRef(value: unknown): ReviewCriterionRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { runId, revision, line, criterionHash } = value as Partial<ReviewCriterionRef>
  if (typeof runId !== 'string' || runId.length === 0 || runId.length > 100
    || typeof revision !== 'string' || revision.length === 0 || revision.length > 4096
    || typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0
    || typeof criterionHash !== 'string' || !sha256.test(criterionHash)) return undefined
  return { runId, revision, line, criterionHash }
}

export function readReviewCaptureRef(value: unknown): ReviewCaptureRef | undefined {
  const criterion = readReviewCriterionRef(value)
  if (criterion === undefined) return undefined
  const hash = (value as Partial<ReviewCaptureRef>).sha256
  return typeof hash === 'string' && sha256.test(hash) ? { ...criterion, sha256: hash } : undefined
}

export function reviewCaptureLink(task: Task, ref: ReviewCaptureRef) {
  return task.reviewCriterionEvidence?.find(group => group.runId === ref.runId && group.revision === ref.revision)
    ?.links.find(link => link.line === ref.line && link.criterionHash === ref.criterionHash
      && link.artifact.kind === 'capture' && link.artifact.sha256 === ref.sha256)
}

export function readReviewCheckRef(value: unknown): ReviewCheckRef | undefined {
  const criterion = readReviewCriterionRef(value)
  if (criterion === undefined) return undefined
  const artifact = readReviewArtifact({ kind: 'check', receipt: (value as Partial<ReviewCheckRef>).receipt })
  return artifact?.kind === 'check' ? { ...criterion, receipt: artifact.receipt } : undefined
}

export function reviewCheckLink(task: Task, ref: ReviewCheckRef) {
  const entry = task.reviewCriterionEvidence?.find(group => group.runId === ref.runId && group.revision === ref.revision)
  const link = entry?.links.find(item => item.line === ref.line && item.criterionHash === ref.criterionHash
    && item.artifact.kind === 'check' && item.artifact.receipt === ref.receipt)
  if (entry !== undefined && link !== undefined) return { link, attempt: entry.attempt }
}

export function readReviewCheckReceipt(value: unknown): ReviewCheckReceipt | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { status, finishedAt, durationMs } = value as Partial<ReviewCheckReceipt>
  if ((status !== 'passed' && status !== 'failed') || typeof finishedAt !== 'number'
    || !Number.isSafeInteger(finishedAt) || finishedAt <= 0 || finishedAt > 8.64e15
    || (durationMs !== undefined && (!Number.isSafeInteger(durationMs) || durationMs < 0))) return undefined
  return { status, finishedAt, ...(durationMs === undefined ? {} : { durationMs }) }
}

export interface SavedReviewDiff {
  computer: string
  sha256: string
  size: number
  oldPath?: string
}

export interface ReviewDiffRef extends ReviewCaptureRef {
  path: string
  contentSha256: string
  size: number
}

function validDiffSize(size: unknown): size is number {
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= REVIEW_DIFF_MAX_BYTES
}

export function readSavedReviewDiffMetadata(value: unknown): SavedReviewDiff | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { computer, sha256: hash, size, oldPath } = value as Partial<SavedReviewDiff>
  if (typeof computer !== 'string' || computer.trim() !== computer || !computer || computer.length > 128
    || typeof hash !== 'string' || !sha256.test(hash) || !validDiffSize(size)
    || (oldPath !== undefined && !isDeliveryPath(oldPath))) return undefined
  return { computer, sha256: hash, size, ...(oldPath === undefined ? {} : { oldPath }) }
}

export function readReviewDiffRef(value: unknown): ReviewDiffRef | undefined {
  const criterion = readReviewCaptureRef(value)
  if (criterion === undefined) return undefined
  const { path, contentSha256, size } = value as Partial<ReviewDiffRef>
  if (!isDeliveryPath(path) || typeof contentSha256 !== 'string' || !sha256.test(contentSha256) || !validDiffSize(size)) return undefined
  return { ...criterion, path, contentSha256, size }
}

export function reviewDiffLink(task: Task, ref: ReviewDiffRef) {
  const entry = task.reviewCriterionEvidence?.find(group => group.runId === ref.runId && group.revision === ref.revision)
  return entry?.links.find(item => item.line === ref.line && item.criterionHash === ref.criterionHash
    && item.artifact.kind === 'diff' && item.artifact.path === ref.path && item.artifact.sha256 === ref.sha256
    && item.savedDiff?.sha256 === ref.contentSha256 && item.savedDiff.size === ref.size)
}

export function readReviewArtifact(value: unknown): ReviewArtifact | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const input = value as Partial<ReviewArtifact>
  if (input.kind === 'check' && typeof input.receipt === 'string'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.receipt)) return { kind: input.kind, receipt: input.receipt }
  if (input.kind === 'capture' && typeof input.sha256 === 'string' && sha256.test(input.sha256)) return { kind: input.kind, sha256: input.sha256 }
  if (input.kind === 'diff' && isDeliveryPath(input.path) && typeof input.sha256 === 'string' && sha256.test(input.sha256)) {
    return { kind: input.kind, path: input.path, sha256: input.sha256 }
  }
}

export function currentCapture(task: Task, sha: string) {
  const attempt = task.attempt
  if (attempt === undefined) return undefined
  return task.proof?.find(line => {
    const capture = line.capture
    if (line.status !== 'passed' || line.image?.id !== sha || (task.worktree && line.tree === undefined)
      || (task.editedAt !== undefined && line.at < task.editedAt) || capture?.taskId !== task.id
      || capture.attemptId !== attempt.attemptId || capture.runId !== attempt.runId) return false
    if (capture.browserPhase === undefined) return true
    return capture.browserPhase === 'after' && task.worktree !== undefined && capture.runNumber === attempt.runNumber
      && (task.reviewTree === undefined || task.reviewTree === line.tree)
      && (task.ownerNode === undefined || task.ownerNode === capture.computer)
  })
}

export const REVIEW_CHECKS = 'tasks.reviewChecks'
export type ReviewCheckState = 'historical' | 'other-tree' | 'reused' | 'recorded' | 'peer' | 'receipt' | 'unverified' | 'verified'

/** Fresh checks can update proof without changing the delivery revision. */
export const reviewChecksRevision = (task: Task): string => JSON.stringify([reviewDeliveryRevision(task), task.updatedAt])

export function reviewCheckState(task: Task, line: TaskProof): ReviewCheckState | undefined {
  if (line.command === undefined || line.status === 'skipped' || line.timedOut) return undefined
  if (line.reusedFrom !== undefined) return 'reused'
  if (task.editedAt !== undefined && line.at < task.editedAt) return 'historical'
  if (task.worktree !== undefined && task.reviewTree !== undefined && line.tree !== undefined && line.tree !== task.reviewTree) return 'other-tree'
  return line.executionReceipt !== undefined ? 'receipt' : 'recorded'
}

export function currentCheck(task: Task, receipt: string) {
  return task.proof?.find(line => line.executionReceipt === receipt && (!task.worktree || line.tree !== undefined)
    && reviewCheckState(task, line) === 'receipt')
}
