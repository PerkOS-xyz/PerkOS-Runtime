import type { PerkosApi, Project, Task } from '../../../shared/contract'
import { cycleTasks } from '../../../shared/cycles'
import { mergeCardState } from '../../../shared/merges'
import { manualMergeLine } from '../../../shared/review'
import type { BoardStore } from './activity-store'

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

/** The board can acknowledge acceptance while the merge RPC is still running. */
function sendAndObserve(api: MergeApi, boards: BoardStore, projectId: string, target: ReadyMerge, signal: AbortSignal): Promise<MergeOutcome | undefined> {
  return new Promise(resolve => {
    let settled = false
    const task = () => boards.get(projectId)?.tasks.find(task => task.id === target.taskId)
    function finish(outcome?: MergeOutcome) {
      clearTimeout(timer)
      off()
      signal.removeEventListener('abort', cancel)
      resolve(outcome)
    }
    function cancel() { finish() }
    const off = boards.subscribe(projectId, () => {
      const observed = observedOutcome(target, task())
      if (observed) finish(observed)
    })
    const timer = setTimeout(() => finish(settled
      ? { target, state: 'failed', message: task()?.reviewNotice || 'The merge was not accepted. Refresh the task.' }
      : { target, state: 'unconfirmed', message: 'Still waiting for acknowledgment. The decision may be running on the merger. Check the task before retrying; remaining decisions were not sent.' }), 10_000)
    signal.addEventListener('abort', cancel, { once: true })
    void (async () => api.tasks.mergeDecision(target.taskId, target.requestId, true))().then(() => {
      settled = true
    }, error => {
      const message = error instanceof Error ? error.message : String(error)
      finish(observedOutcome(target, task()) ?? (/timeout|timed? out|did not answer|connection|disconnect/i.test(message)
        ? { target, state: 'unconfirmed', message: 'No confirmation received. The decision may still be applied on the merger. Check the task before retrying; remaining decisions were not sent.' }
        : { target, state: 'failed', message }))
    })
  })
}

/** Each explicit selection uses the desktop's existing person-only merge handler. No new approval route. */
export async function acceptSelectedMerges(api: MergeApi, boards: BoardStore, projectId: string, targets: readonly ReadyMerge[],
  signal: AbortSignal, report: (outcome: MergeOutcome) => void,
  progress?: (target: ReadyMerge, position: number, total: number) => void): Promise<void> {
  const seen = new Set<string>()
  for (const [index, target] of targets.entries()) {
    if (signal.aborted) break
    if (seen.has(target.taskId)) continue
    seen.add(target.taskId)
    progress?.(target, index + 1, targets.length)
    try {
      const project = (await api.projects.list()).find(project => project.id === projectId)
      const board = await boards.ensure(projectId)
      if (signal.aborted) break
      const current = project && board && readyMerges(project, board.tasks).find(merge => merge.taskId === target.taskId)
      if (!current || current.identity !== target.identity) throw new Error('This merge changed. Refresh and review it again.')
      const outcome = await sendAndObserve(api, boards, projectId, target, signal)
      if (!outcome) break
      report(outcome)
      if (outcome.state === 'unconfirmed') break
    } catch (error) {
      report({ target, state: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
}
