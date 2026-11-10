import type { PlanTask } from './contract'

/** Files listed by more than one task, with each task counted once. */
export function planFileOverlaps(tasks: readonly PlanTask[]): Array<{ file: string; tasks: PlanTask[] }> {
  const byFile = new Map<string, PlanTask[]>()
  for (const task of tasks) {
    for (const file of new Set((task.files ?? []).map(file => file.trim()).filter(Boolean))) {
      const owners = byFile.get(file) ?? []
      if (!owners.some(owner => owner.id === task.id)) owners.push(task)
      byFile.set(file, owners)
    }
  }
  return [...byFile].filter(([, owners]) => owners.length > 1).map(([file, owners]) => ({ file, tasks: owners }))
}
