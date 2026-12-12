import type { Context } from '@deepseek-ai/cordis'
import { isDeliveryPath } from '../../../shared/folder-delivery'
import { hasUnseen } from '../../../shared/unseen'
import { protectedPath } from '../../core/task-files'
import { validateScopePaths } from '../../core/task-scope'

export function readHandoffOutputFile(value: unknown): string | undefined {
  if (value === undefined) return
  if (!isDeliveryPath(value) || value.trim() !== value || hasUnseen(value) || protectedPath(value)) {
    throw new Error('Enter a relative, unprotected path for the expected file.')
  }
  return value
}

export function handoffOutputFiles(ctx: Context, projectId: string, path: string | undefined): string[] | undefined {
  if (path === undefined) return
  const folder = ctx.projects.readyFolder(projectId)
  if (!folder) throw new Error(ctx.projects.folderWait(projectId))
  const checked = validateScopePaths([path], folder.path, ctx.projects.project(projectId))
  if ('error' in checked) throw new Error(checked.error)
  return checked.paths
}
