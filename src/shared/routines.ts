import type { Routine } from './contract'
import { FOLDER_DELIVERY_FILES, isDeliveryPath, protectedPath } from './folder-delivery'

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function readRoutineFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > FOLDER_DELIVERY_FILES) return undefined
  const files: unknown[] = [...value]
  if (!files.every(isDeliveryPath) || files.some(protectedPath) || new Set(files).size !== files.length) return undefined
  return files
}

export function readRoutine(projectId: string, id: string, fields: Record<string, unknown>): Routine | undefined {
  const { name, prompt, acceptance, agentId, ownerNode, every, enabled, createdAt, lastRunAt, lastTaskId, deleted } = fields
  if (deleted === true || !nonempty(name) || name.length > 120 || /[\r\n\u2028\u2029]/u.test(name)) return
  const files = readRoutineFiles(fields.files)
  if (fields.files !== undefined && files === undefined) return undefined
  if (!nonempty(prompt) || !nonempty(agentId) || !nonempty(ownerNode) || typeof enabled !== 'boolean') return
  if (!integer(createdAt, 0, 8.64e15) || (lastRunAt !== undefined && !integer(lastRunAt, 0, 8.64e15))) return
  if ((acceptance != null && typeof acceptance !== 'string') || (lastTaskId !== undefined && !nonempty(lastTaskId))) return
  if (typeof every !== 'object' || every === null) return
  const { kind, hours, hour, minute } = every as Record<string, unknown>
  let schedule: Routine['every']
  if (kind === 'hours' && integer(hours, 1, 168)) schedule = { kind, hours }
  else if (kind === 'daily' && integer(hour, 0, 23) && integer(minute, 0, 59)) schedule = { kind, hour, minute }
  else return
  return {
    projectId, id, name, prompt, agentId, ownerNode, every: schedule, enabled, createdAt,
    ...(typeof acceptance === 'string' && { acceptance }),
    ...(files !== undefined && { files }),
    ...(lastRunAt !== undefined && { lastRunAt }),
    ...(lastTaskId !== undefined && { lastTaskId }),
  }
}

export function nextRun(routine: Routine, _now: number): number {
  const anchor = routine.lastRunAt ?? routine.createdAt
  const { every } = routine
  if (every.kind === 'hours') return anchor + every.hours * 3_600_000
  const due = new Date(anchor)
  due.setHours(every.hour, every.minute, 0, 0)
  if (due.getTime() <= anchor) {
    due.setDate(due.getDate() + 1)
    due.setHours(every.hour, every.minute, 0, 0)
  }
  return due.getTime()
}
