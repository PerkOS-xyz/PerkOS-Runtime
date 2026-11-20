import type { WorkState } from './contract'

/** Fields consumed by board counts, assignment summaries, and busy indicators. */
export type RunAssignment = Pick<WorkState, 'projectId' | 'taskId' | 'agentId' | 'state' | 'taskLabel' | 'phase'>

export function runAssignments(work: readonly WorkState[]): RunAssignment[] {
  return work.map(({ projectId, taskId, agentId, state, taskLabel, phase }) => ({
    projectId, taskId, agentId, state,
    ...(taskLabel === undefined ? {} : { taskLabel }),
    ...(phase === undefined ? {} : { phase }),
  }))
}

export function sameAssignments(previous: readonly RunAssignment[], next: readonly RunAssignment[]): boolean {
  if (previous.length !== next.length) return false
  const byTask = new Map(previous.map(run => [run.taskId, run]))
  return next.every(run => {
    const before = byTask.get(run.taskId)
    return before?.projectId === run.projectId && before.agentId === run.agentId && before.state === run.state
  })
}

