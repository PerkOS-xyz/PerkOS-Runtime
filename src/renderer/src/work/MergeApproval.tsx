import { manualMergeLine } from '../../../shared/review'
import { useEffect, useState } from 'react'
import type { Project, Task } from '../../../shared/contract'
import { canRetryMergeCard, formatMergeTurnWait, mergeCardState, mergeFailureOutput, mergeTurnCardNotice } from '../../../shared/merges'
import { isMergeBaseMoved, isMergeTurnWaiting, MERGE_BASE_MOVED } from '../../../shared/review-exits'

export function useMergeTurnClock(active: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    // The clock may have stopped long ago: start from the current time, not the last tick.
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** `named` adds the task's code, for places such as the chat's tray where the card is not around it. */
export function MergeApproval({ project, task, named = false, turnNotice: boardTurnNotice }: { project: Pick<Project, 'merger'>; task: Task; named?: boolean; turnNotice?: string | undefined }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = task.mergeRequest
  const savedTurnNotice = mergeTurnCardNotice(request)
  const now = useMergeTurnClock(boardTurnNotice === undefined && task.mergeTurnWait !== undefined && isMergeTurnWaiting(savedTurnNotice))
  if (manualMergeLine(task)) return null
  if (!request || mergeCardState(project, task) === undefined) return null
  const decide = async (accept: boolean) => {
    if (busy) return
    setBusy(true)
    try { await window.perkos.tasks.mergeDecision(task.id, request.id, accept) }
    catch (error) { setError(String(error)) }
    finally { setBusy(false) }
  }
  const movingBase = request.reason === MERGE_BASE_MOVED || isMergeBaseMoved(request.reason)
  const turnNotice = savedTurnNotice === undefined ? undefined : boardTurnNotice ?? formatMergeTurnWait(savedTurnNotice, task.mergeTurnWait, now)
  const reason = movingBase || turnNotice !== undefined ? '' : request.reason.includes('Unsupported host GitHub operation')
    ? 'PerkOS could not read this pull request on GitHub' : request.reason
  const pr = `PR #${request.pr.split('/').pop()}`
  const state = turnNotice ?? (movingBase ? MERGE_BASE_MOVED : request.state === 'merged' ? (request.mergedBy || 'Already merged')
    : request.state === 'ready' ? `Ready to merge ${pr}`
    : request.state === 'blocked' ? 'Merge blocked'
    : request.state === 'merging' ? `Merging ${pr}`
    : request.state === 'dismissed' ? `Waiting to merge ${pr}`
    : `${project.merger?.name ?? 'The merger'} is getting ${pr} ready`)
  return <div className="merge-approval" role="group" aria-label="Merge approval" onClick={event => event.stopPropagation()}>
    <span className="board-card-live" role="status" title={mergeFailureOutput(task)}>{named && task.code !== undefined && <strong className="merge-task-code">{task.code}</strong>}{state}{request.state === 'blocked' && reason ? ':' : ''}{reason && <span className="board-card-error merge-reason">{reason}</span>}</span>
    {request.summary && <span className="board-card-prompt">{request.summary}</span>}
    {error && <p role="alert">{error}</p>}
    {request.state === 'ready' && <div className="review-actions"><button className="primary" disabled={busy} onClick={() => void decide(true)}>Merge</button><button disabled={busy} onClick={() => void decide(false)}>Not now</button></div>}
    {canRetryMergeCard(request) && <button disabled={busy} onClick={() => void decide(true)}>Try the merge again</button>}
    {request.state === 'dismissed' && <button disabled={busy} onClick={() => void decide(false)}>Ask again</button>}
  </div>
}
