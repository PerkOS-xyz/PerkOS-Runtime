import type { CoreEvent } from './contract'

export type Toast = {
  id: string
  projectId: string
  taskId?: string
  title: string
  body?: string
  sticky: boolean
  durationMs?: number
  at: number
}

type Milestone = Extract<CoreEvent, { type: 'task/milestone' }>['milestone']

const titleSuffix: Partial<Record<Milestone, string>> = {
  merged: 'merged',
  done: 'is done',
  'sent-back': 'was sent back',
  failed: 'stopped',
  question: 'needs you',
}

export function toastOf(event: CoreEvent, onScreen?: string): Toast | undefined {
  const message = event.type === 'node/event' ? event.event : event
  if (message.type !== 'task/milestone' || message.projectId === onScreen) return undefined

  const { projectId, taskId, messageId, milestone, code, reason, name, at } = message
  const suffix = titleSuffix[milestone]
  if (!suffix) return undefined

  return {
    id: `${projectId}:${taskId ?? messageId ?? at}`,
    projectId,
    taskId,
    title: `${code || 'A task'} ${suffix}`,
    body: reason?.slice(0, 140) ?? name,
    sticky: milestone === 'failed',
    ...(milestone === 'question' ? { durationMs: 15_000 } : {}),
    at,
  }
}

export function addToast(list: readonly Toast[], toast: Toast, max = 3): Toast[] {
  const next = [...list]
  const existing = next.findIndex((entry) => entry.id === toast.id)
  if (existing === -1) next.push(toast)
  else next[existing] = toast

  return next.slice(Math.max(0, next.length - max))
}
