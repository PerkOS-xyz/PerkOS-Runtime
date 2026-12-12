import type { Task } from './contract'

export const FOLDER_DELIVERY_FILE = 'tasks.folderDeliveryFile'
export const LINK_FOLDER_CRITERION_EVIDENCE = 'tasks.linkFolderCriterionEvidence'
export const FOLDER_CRITERION_EVIDENCE_LIMIT = 10
export const FOLDER_CRITERION_LABEL_LIMIT = 200

export const FOLDER_DELIVERY_FILES = 10
export const FOLDER_DELIVERY_BYTES = 2 * 1024 * 1024
export const FOLDER_DELIVERY_HISTORY = 5

export interface FolderDeliveryFile {
  path: string
  size: number
  sha256: string
  stored?: true
}

export interface FolderCriterionEvidence {
  line: number
  criterion: string
  criterionHash: string
  path: string
  sha256: string
}

export interface FolderDeliveryEvidence {
  runId: string
  links: FolderCriterionEvidence[]
}

export interface FolderDelivery {
  runId: string
  attempt: number
  copiedOn?: string
  files: FolderDeliveryFile[]
  omitted: number
}

export type ReviewFileRef = Pick<FolderDelivery, 'runId'> & Omit<FolderDeliveryFile, 'stored'>
  & Pick<FolderCriterionEvidence, 'line' | 'criterionHash'>

export function readReviewFileRef(value: unknown): ReviewFileRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { runId, path, size, sha256, line, criterionHash } = value as Partial<ReviewFileRef>
  if (typeof runId !== 'string' || !runId || runId.length > 120 || !isDeliveryPath(path)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > FOLDER_DELIVERY_BYTES
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
    || typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0
    || typeof criterionHash !== 'string' || !/^[a-f0-9]{64}$/.test(criterionHash)) return undefined
  return { runId, path, size, sha256, line, criterionHash }
}

export function savedReviewFile(task: Task | undefined, ref: ReviewFileRef, computer: string): FolderDeliveryFile | undefined {
  const linked = task?.folderCriterionEvidence?.find(entry => entry.runId === ref.runId)?.links
    .some(link => link.line === ref.line && link.criterionHash === ref.criterionHash && link.path === ref.path && link.sha256 === ref.sha256)
  if (!linked) return undefined
  return task?.folderDeliveries?.find(delivery => delivery.runId === ref.runId && delivery.copiedOn === computer)?.files
    .find(file => file.stored && file.path === ref.path && file.sha256 === ref.sha256 && file.size === ref.size)
}

export function isDeliveryPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 240 && !/[\\:\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part.trim() !== '' && part !== '.' && part !== '..')
}

export const protectedPath = (path: string): boolean => path.split(/[\\/]/).some(name =>
  /^(?:\.git|\.perkos|\.env.*|\.npmrc|\.pypirc|\.netrc|secrets\..*|credentials.*|id_.*)$/i.test(name)
  || /\.(pem|key|p12|pfx|p8|der|crt|cer)$/i.test(name))
