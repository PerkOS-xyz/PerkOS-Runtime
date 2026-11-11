import type { Project, Task } from './contract'

export const cycleId = (projectId: string, number: number): string => `${projectId}:cycle:${number}`
export function cycleTasks(project: Project, tasks: readonly Task[], selected = project.currentCycleId ?? cycleId(project.id, 1)): Task[] {
  return tasks.filter(task => (task.cycleId ?? cycleId(project.id, 1)) === selected)
}
export function pastCycleLine(project: Project, tasks: readonly Task[]): string {
  const current = new Set(cycleTasks(project, tasks).map(task => task.id))
  return `Past cycles finished ${tasks.filter(task => !current.has(task.id) && task.status === 'Done').length} tasks.`
}
