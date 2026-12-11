import type { Task, TaskProof } from './contract'
import { isDeliveryPath } from './folder-delivery'
import { reviewDeliveryRevision } from './review'

export const REVIEW_CRITERION_CAPTURE = 'tasks.reviewCriterionCapture'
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
}

export interface ReviewCriterionEvidence {
  runId: string
  attempt: number
  revision: string
  links: ReviewCriterionEvidenceLink[]
}

const sha256 = /^[a-f0-9]{64}$/

export interface ReviewCaptureRef {
  runId: string
  revision: string
  line: number
  criterionHash: string
  sha256: string
}

export function readReviewCaptureRef(value: unknown): ReviewCaptureRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { runId, revision, line, criterionHash, sha256: hash } = value as Partial<ReviewCaptureRef>
  if (typeof runId !== 'string' || runId.length === 0 || runId.length > 100
    || typeof revision !== 'string' || revision.length === 0 || revision.length > 4096
    || typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0
    || typeof criterionHash !== 'string' || !sha256.test(criterionHash)
    || typeof hash !== 'string' || !sha256.test(hash)) return undefined
  return { runId, revision, line, criterionHash, sha256: hash }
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
