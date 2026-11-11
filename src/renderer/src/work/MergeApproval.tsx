import { useState } from 'react'
import type { Project, Task } from '../../../shared/contract'

export function MergeApproval({ project, task }: { project: Project; task: Task }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = task.mergeRequest
  if (!project.merger || !request || task.dispatchState !== 'awaiting_merge' || request.state === 'merged') return null
  const decide = async (accept: boolean) => {
    if (busy) return
    setBusy(true)
    try { await window.perkos.tasks.mergeDecision(task.id, request.id, accept) }
    catch (error) { setError(String(error)) }
    finally { setBusy(false) }
  }
  return <div className="review-actions" role="group" aria-label="Merge approval" onClick={event => event.stopPropagation()}>
    <p>{project.merger.name} {request.state === 'ready' ? 'is ready to merge' : 'is waiting to merge'} PR #{request.pr.split('/').pop()}</p>
    {request.summary && <p>{request.summary}</p>}
    {request.reason && <p role="status">{request.reason}</p>}
    {error && <p role="alert">{error}</p>}
    {request.state === 'ready' && <><button disabled={busy} onClick={() => void decide(true)}>Merge</button><button disabled={busy} onClick={() => void decide(false)}>Not now</button></>}
    {request.state === 'dismissed' && <button disabled={busy} onClick={() => void decide(false)}>Ask again</button>}
  </div>
}
