import type { Task } from './contract'
import { isDeliveryPath, type FolderCriterionEvidence } from './folder-delivery'
import { folderDeliveryApprovalRevision, savedFolderDelivery } from './review'

export const SEND_BACK_REVIEW_ANCHOR = 'tasks.sendBackReviewAnchor'

interface FileAnchor { kind: 'file'; runId: string; attempt: number; path: string; sha256: string }
interface CriterionAnchor { kind: 'criterion'; line: number; text: string }
export type ReviewFeedbackAnchor = FileAnchor | CriterionAnchor

export function reviewCriteria(acceptance?: string): CriterionAnchor[] {
  return (acceptance ?? '').split('\n').flatMap((value, index) => {
    const text = value.trim()
    return text !== '' && text.length <= 4000 ? [{ kind: 'criterion' as const, line: index + 1, text }] : []
  })
}

export function readReviewFeedbackAnchor(value: unknown): ReviewFeedbackAnchor | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const input = value as Partial<FileAnchor> | Partial<CriterionAnchor>
  if (input.kind === 'criterion') {
    const { line, text } = input
    if (typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && typeof text === 'string' && text.length <= 4000
      && text !== '' && text.trim() === text && !/[\r\n]/.test(text)) return { kind: input.kind, line, text }
  } else if (input.kind === 'file') {
    const { runId, attempt, path, sha256 } = input
    if (typeof runId === 'string' && runId.length > 0 && runId.length <= 100 && typeof attempt === 'number'
      && Number.isSafeInteger(attempt) && attempt > 0 && isDeliveryPath(path)
      && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)) return { kind: input.kind, runId, attempt, path, sha256 }
  }
}

export function reviewFeedbackAnchorMatches(task: Task, anchor: ReviewFeedbackAnchor): boolean {
  if (anchor.kind === 'criterion') {
    const criterion = task.acceptance?.split('\n')[anchor.line - 1]?.trim()
    return criterion === anchor.text
  }
  const delivery = savedFolderDelivery(task)
  return delivery?.runId === anchor.runId && delivery.attempt === anchor.attempt
    && delivery.files.some(file => file.stored === true && file.path === anchor.path && file.sha256 === anchor.sha256)
}

export const reviewFeedbackLabel = (anchor: ReviewFeedbackAnchor): string => anchor.kind === 'file'
  ? `Attempt ${anchor.attempt} · ${anchor.path}` : `Done when · ${anchor.text}`

export function folderEvidenceFor(task: Task, runId: string): readonly FolderCriterionEvidence[] {
  return task.folderCriterionEvidence?.find(delivery => delivery.runId === runId)?.links ?? []
}

export function criterionEvidenceRevision(task: Task): string | undefined {
  const revision = folderDeliveryApprovalRevision(task)
  const delivery = savedFolderDelivery(task)
  return revision === undefined || delivery === undefined ? undefined : JSON.stringify([revision, folderEvidenceFor(task, delivery.runId)])
}

export function reviewFeedbackText(text: string, anchor?: ReviewFeedbackAnchor): string {
  if (anchor === undefined) return text
  const context = anchor.kind === 'file'
    ? `For ${anchor.path} from saved attempt ${anchor.attempt}` : `For this acceptance criterion — ${anchor.text}`
  return context.slice(0, 400) + '\n' + text
}
