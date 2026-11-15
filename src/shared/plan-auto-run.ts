/**
 * Approving a plan can also turn the board on. That goes through the same check as the board's own switch, over the
 * tasks already on the board and the ones the plan is about to add, so the board is never turned on from the plan
 * with work that cannot finish.
 */
import { type AutoRunProblem, type CheckComputer, autoRunProblems } from './auto-run-check'
import type { PlanTask, Project, Task } from './contract'

/**
 * @param project - the project, with its review and merge settings and whether its board already runs on its own.
 * @param board - the tasks of the cycle the board shows.
 * @param plan - the tasks the plan adds when it is approved.
 * @param computers - the project's computers, as this window sees them.
 * @returns what would keep the board from running on its own once the plan is on it, the worst first; empty when it
 *   is ready, and when the board already runs on its own, since approving turns nothing on then.
 */
export function planStoppers(project: Pick<Project, 'review' | 'merger' | 'autoRun'>, board: readonly Task[], plan: readonly PlanTask[], computers: readonly CheckComputer[]): AutoRunProblem[] {
  if (project.autoRun === true) return []
  // A plan approved on another computer may already be on this board: its tasks keep their ids.
  const known = new Set(board.map(task => task.id))
  const added = plan.filter(task => !known.has(task.id)).map(task => ({
    id: task.id,
    name: task.name,
    status: 'Backlog' as const,
    prompt: task.prompt,
    acceptance: task.acceptance,
    ...(task.agentId === undefined ? {} : { agentId: task.agentId }),
    ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode }),
  }))
  return autoRunProblems(project, [...board, ...added], computers)
}
