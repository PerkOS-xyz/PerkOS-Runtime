import type { Task, TaskStatus } from './contract'

export function boardStatusLine(tasks: readonly Pick<Task, 'status'>[]): string {
  const counts: Record<TaskStatus, number> = { 'In progress': 0, Review: 0, Backlog: 0, Done: 0 }
  for (const { status } of tasks) counts[status]++
  const parts = [
    counts['In progress'] ? `${counts['In progress']} in progress` : '',
    counts.Review ? `${counts.Review} in review` : '',
    counts.Backlog ? `${counts.Backlog} in backlog` : '',
  ].filter(Boolean)
  if (parts.length > 0) return `${parts.join(', ')}.`
  return counts.Done > 0 ? 'Every task is done.' : 'No tasks yet.'
}
