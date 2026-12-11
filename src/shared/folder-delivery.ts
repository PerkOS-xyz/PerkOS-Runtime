export const FOLDER_DELIVERY_FILE = 'tasks.folderDeliveryFile'

export const FOLDER_DELIVERY_FILES = 10
export const FOLDER_DELIVERY_BYTES = 2 * 1024 * 1024
export const FOLDER_DELIVERY_HISTORY = 5

export interface FolderDeliveryFile {
  path: string
  size: number
  sha256: string
  stored?: true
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
