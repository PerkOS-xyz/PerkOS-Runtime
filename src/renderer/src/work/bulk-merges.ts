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

export interface MergeOutcome { target: ReadyMerge; state: 'accepted' | 'merged' | 'failed' | 'unconfirmed'; message: string }
type MergeApi = Pick<PerkosApi, 'projects' | 'tasks'>

function observedOutcome(target: ReadyMerge, task: Task | undefined): MergeOutcome | undefined {
  if (!task || task.pr !== target.pr || task.approvedHead !== target.head
    || (task.status !== 'Done' && task.mergeRequest?.id !== target.requestId)) {
    return { target, state: 'unconfirmed', message: 'The request changed after sending. Check the task before retrying.' }
  }
  const request = task.mergeRequest
  if (task.status === 'Done' || request?.state === 'merged') return { target, state: 'merged', message: 'Merged' }
  if (request?.state === 'merging') return { target, state: 'accepted', message: 'Accepted. Integration and checks continue on the board.' }
  if (request && ['blocked', 'dismissed', 'retry'].includes(request.state)) {
    return { target, state: 'failed', message: request.reason || task.reviewNotice || 'The integration needs attention. Open the task.' }
  }
  return undefined
}

/** The merge RPC can outlive its transport timeout: acknowledge recorded state, not the end of its tests. */
async function sendAndObserve(api: MergeApi, projectId: string, target: ReadyMerge, active: () => boolean): Promise<MergeOutcome | undefined> {
  let settled = false
  let failure: unknown
  // Consume late transport failures too: an observed acceptance must not turn into a false failure later.
  const completion = (async () => api.tasks.mergeDecision(target.taskId, target.requestId, true))()
    .then(() => { settled = true }, error => { settled = true; failure = error })
  for (let poll = 0; poll < 20; poll++) {
    if (!active()) return undefined
    let task: Task | undefined
    try { task = (await api.tasks.list(projectId)).find(task => task.id === target.taskId) }
    catch {
      return { target, state: 'unconfirmed', message: 'Decision sent, but its state could not be read. Check the merger before retrying; remaining decisions were not sent.' }
    }
    const observed = observedOutcome(target, task)
    if (observed) return observed
    if (settled) {
      const message = failure instanceof Error ? failure.message : failure === undefined ? undefined : String(failure)
      if (message && /timeout|timed? out|did not answer|connection|disconnect/i.test(message)) {
        return { target, state: 'unconfirmed', message: 'No confirmation received. The decision may still be applied on the merger. Check the task before retrying; remaining decisions were not sent.' }
      }
      return { target, state: 'failed', message: message || task?.reviewNotice || 'The merge was not accepted. Refresh the task.' }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([completion, new Promise<void>(resolve => { timer = setTimeout(resolve, 500) })]) }
    finally { if (timer !== undefined) clearTimeout(timer) }
  }
  return { target, state: 'unconfirmed', message: 'Still waiting for acknowledgment. The decision may be running on the merger. Check the task before retrying; remaining decisions were not sent.' }
}

/** Each explicit selection uses the desktop's existing person-only merge handler. No new approval route. */
export async function acceptSelectedMerges(api: MergeApi, projectId: string, targets: readonly ReadyMerge[],
  active: () => boolean, report: (outcome: MergeOutcome) => void,
  progress?: (target: ReadyMerge, position: number, total: number) => void): Promise<void> {
  const seen = new Set<string>()
  for (const [index, target] of targets.entries()) {
    if (!active()) break
    if (seen.has(target.taskId)) continue
    seen.add(target.taskId)
    progress?.(target, index + 1, targets.length)
    try {
      const project = (await api.projects.list()).find(project => project.id === projectId)
      const tasks = await api.tasks.list(projectId)
      const current = project && readyMerges(project, tasks).find(merge => merge.taskId === target.taskId)
      if (!current || current.identity !== target.identity) throw new Error('This merge changed. Refresh and review it again.')
      if (!active()) break
      const outcome = await sendAndObserve(api, projectId, target, active)
      if (!outcome) break
      report(outcome)
      if (outcome.state === 'unconfirmed') break
    } catch (error) {
      report({ target, state: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
}
