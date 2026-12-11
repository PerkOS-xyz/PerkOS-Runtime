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

export function isDeliveryPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 240 && !/[\\:\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part.trim() !== '' && part !== '.' && part !== '..')
}
