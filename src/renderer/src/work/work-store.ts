import type { WorkState } from '../../../shared/contract'
import { KeyedStore, sameSnapshot } from '../snapshots'

import { type RunAssignment, runAssignments, sameAssignments } from '../../../shared/work-assignments'

export class WorkStore extends KeyedStore<WorkState> {
  private ids = new Set<string>()
  assignments: RunAssignment[] = []

  replace(work: readonly WorkState[]): boolean {
    const assignments = runAssignments(work)
    const changed = !sameAssignments(this.assignments, assignments) || assignments.some(run => {
      const before = this.get(run.taskId)
      return before?.taskLabel !== run.taskLabel || before?.phase !== run.phase
    })
    if (changed) this.assignments = assignments
    const next = new Set(work.map(run => run.taskId))
    for (const id of this.ids) if (!next.has(id)) this.set(id, undefined)
    for (const run of work) if (!sameSnapshot(this.get(run.taskId), run)) this.set(run.taskId, run)
    this.ids = next
    return changed
  }
}
export const workStore = new WorkStore()
