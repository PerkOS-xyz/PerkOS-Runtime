import { createHash } from 'node:crypto'
import { field } from './json'

export interface CloudReviewArtifactRequest {
  requestId: string
  bindingId: string
  executionApprovalId: string
  targetDigest: string
  receiptId: string
  stepId: string
  reviewApprovalId: string
  reviewRevision: number
  part: 'plan'
  accessOnly?: true
  expectedDigest?: string
}

const identityFields = ['apiVersion', 'kind', 'requestId', 'runId', 'attemptId', 'stepId', 'reviewId',
  'reviewApprovalId', 'reviewRevision', 'part', 'digest']
const fields = [...identityFields, 'mediaType', 'text']
const maxPlanBytes = 256 * 1024

export function verifiedCloudReviewAccess(value: unknown, request: CloudReviewArtifactRequest,
  expected: { runId: string; attemptId: string; reviewId: string }): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === identityFields.length &&
    identityFields.every(key => Object.hasOwn(value, key)) && field(value, 'apiVersion') === 'perkos.execution/v1alpha1' &&
    field(value, 'kind') === 'ExecutionReviewArtifactAccess' && field(value, 'requestId') === request.requestId &&
    field(value, 'runId') === expected.runId && field(value, 'attemptId') === expected.attemptId && field(value, 'reviewId') === expected.reviewId &&
    field(value, 'stepId') === request.stepId && field(value, 'reviewApprovalId') === request.reviewApprovalId &&
    field(value, 'reviewRevision') === request.reviewRevision && field(value, 'part') === request.part &&
    field(value, 'digest') === request.expectedDigest
}

export function verifiedCloudReviewPlan(value: unknown, request: CloudReviewArtifactRequest,
  expected: { runId: string; attemptId: string }): string | undefined {
  const text = field(value, 'text')
  const digest = field(value, 'digest')
  const reviewId = field(value, 'reviewId')
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== fields.length ||
    !fields.every(key => Object.hasOwn(value, key)) || field(value, 'apiVersion') !== 'perkos.execution/v1alpha1' ||
    field(value, 'kind') !== 'ExecutionReviewArtifact' || field(value, 'requestId') !== request.requestId ||
    field(value, 'runId') !== expected.runId || field(value, 'attemptId') !== expected.attemptId ||
    field(value, 'stepId') !== request.stepId || field(value, 'reviewApprovalId') !== request.reviewApprovalId ||
    field(value, 'reviewRevision') !== request.reviewRevision || field(value, 'part') !== request.part ||
    field(value, 'mediaType') !== 'text/markdown; charset=utf-8' ||
    typeof reviewId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(reviewId) ||
    typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text) || Buffer.byteLength(text, 'utf8') > maxPlanBytes) return
  if (digest === 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')) return text
}
