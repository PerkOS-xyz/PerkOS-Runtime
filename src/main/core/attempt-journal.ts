import type { Context } from '@deepseek-ai/cordis'
import type { ReviewRecord, Task, TaskAttempt } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'

export function readTaskAttempt(taskId: string, value: unknown): TaskAttempt | undefined {
  const { attemptId, runId, runNumber, agentId, agentProfileVersion } = (value ?? {}) as Partial<TaskAttempt>
  if (typeof runNumber !== 'number' || !Number.isSafeInteger(runNumber) || runNumber < 1 ||
    attemptId !== `${taskId}:${runNumber}` || typeof runId !== 'string' || typeof agentId !== 'string') return undefined
  const version = typeof agentProfileVersion === 'number' && Number.isSafeInteger(agentProfileVersion) && agentProfileVersion > 0
    ? agentProfileVersion : undefined
  return { attemptId, runId, runNumber, agentId, ...(version === undefined ? {} : { agentProfileVersion: version }) }
}

export function taskJournal(task: Task | undefined): LogFields {
  return {
    projectId: task?.projectId,
    taskId: task?.id,
    taskCode: task?.code,
    attemptId: task === undefined ? undefined : task.attempt?.attemptId ?? null,
    runId: task?.attempt?.runId,
    agentId: task?.attempt?.agentId ?? task?.agentId,
  }
}

export function mergeJournal(task: Task): LogFields {
  const attempt = task.mergeApproval ? task.mergeApproval.attempt : task.attempt
  return { ...taskJournal({ ...task, attempt }), pr: task.pr }
}

export interface MergeSummary {
  via: 'reviewer' | 'automatic' | 'manual' | 'github' | 'local'
  attempts: number
  sinceApprovedMs: number | null
  durationMs: number | null
}

export function mergeSummary(task: Task, via: MergeSummary['via'], attempts: number, durationMs: number | null, at = Date.now()): MergeSummary {
  return { via, attempts, sinceApprovedMs: task.mergeApproval ? Math.max(0, at - task.mergeApproval.at) : null, durationMs }
}

export function reviewJournal(record: Pick<ReviewRecord, 'id' | 'projectId' | 'taskId' | 'taskCode' | 'attempt' | 'agentId'>, task?: Task): LogFields {
  const attempt = readTaskAttempt(record.taskId, record.attempt)
  return {
    projectId: record.projectId,
    taskId: record.taskId,
    taskCode: record.taskCode ?? task?.code,
    attemptId: attempt?.attemptId ?? null,
    runId: attempt?.runId ?? null,
    agentId: record.agentId,
    reviewId: record.id,
  }
}

export function logTaskFields(ctx: Context, fields: LogFields): LogFields {
  if (!fields.taskId || fields.attemptId !== undefined) return fields
  const projects = ctx.get('projects')
  const task = projects?.task(fields.taskId, fields.projectId ?? undefined)
  const reviews = task?.reviews ?? (fields.projectId ? projects?.reviewSummaries(fields.projectId) : undefined)
  const record = reviews?.find(review => review.id === fields.reviewId && review.taskId === fields.taskId)
  if (!task && !record) return fields
  const subject = record === undefined ? taskJournal(task) : reviewJournal(record, task)
  return {
    ...fields,
    projectId: fields.projectId ?? subject.projectId,
    taskCode: fields.taskCode ?? subject.taskCode,
    agentId: fields.agentId ?? subject.agentId,
    attemptId: subject.attemptId,
    runId: fields.runId ?? subject.runId,
  }
}
