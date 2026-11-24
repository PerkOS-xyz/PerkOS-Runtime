import type { PerkosApi, Project, Task } from '../../../shared/contract'
import { cycleTasks } from '../../../shared/cycles'
import { mergeCardState } from '../../../shared/merges'
import { manualMergeLine } from '../../../shared/review'

export interface ReadyMerge {
  taskId: string
  code: string
  name: string
  requestId: string
  head: string
  pr: string
  summary: string
  identity: string
}

/** Only the same requests the individual Merge control offers, with their reviewed heads intact. */
export function readyMerges(project: Project, tasks: readonly Task[]): ReadyMerge[] {
  return cycleTasks(project, tasks).flatMap(task => {
    const request = task.mergeRequest
    if (task.projectId !== project.id || task.status !== 'Review' || task.reviewAttempt || task.conflicts?.length
      || manualMergeLine(task) || mergeCardState(project, task) !== 'ready' || !request
      || !request.head || task.approvedHead !== request.head || task.pr !== request.pr) return []
    return [{ taskId: task.id, code: task.code ?? '', name: task.name, requestId: request.id,
      head: request.head, pr: request.pr, summary: request.summary,
      identity: JSON.stringify([task.id, request.id, request.head, request.pr, task.approvalBy, task.mergeApproval?.at,
        project.merger?.nodeId, project.merger?.agentId, project.currentCycleId, task.cycleId]),
    }]
  })
}

export interface MergeOutcome { target: ReadyMerge; state: 'accepted' | 'merged' | 'failed'; message: string }
type MergeApi = Pick<PerkosApi, 'projects' | 'tasks'>

/** Each explicit selection uses the desktop's existing person-only merge handler. No new approval route. */
export async function acceptSelectedMerges(api: MergeApi, projectId: string, targets: readonly ReadyMerge[],
  active: () => boolean, report: (outcome: MergeOutcome) => void): Promise<void> {
  const seen = new Set<string>()
  for (const target of targets) {
    if (!active()) break
    if (seen.has(target.taskId)) continue
    seen.add(target.taskId)
    try {
      const project = (await api.projects.list()).find(project => project.id === projectId)
      const tasks = await api.tasks.list(projectId)
      const current = project && readyMerges(project, tasks).find(merge => merge.taskId === target.taskId)
      if (!current || current.identity !== target.identity) throw new Error('This merge changed. Refresh and review it again.')
      if (!active()) break
      await api.tasks.mergeDecision(target.taskId, target.requestId, true)
      const after = (await api.tasks.list(projectId)).find(task => task.id === target.taskId)
      const request = after?.mergeRequest
      if (after?.pr !== target.pr || after.approvedHead !== target.head) {
        throw new Error('Could not confirm this decision. Refresh the task before trying again.')
      }
      if (after.status === 'Done' || (request?.id === target.requestId && request.state === 'merged')) {
        report({ target, state: 'merged', message: 'Merged' })
      } else if (request?.id === target.requestId && request.state === 'merging') {
        report({ target, state: 'accepted', message: 'Accepted; integration is still running.' })
      } else {
        throw new Error(request?.reason || after.reviewNotice || 'The merge was not accepted. Refresh the task.')
      }
    } catch (error) {
      report({ target, state: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
}
