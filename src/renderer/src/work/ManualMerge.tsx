import { useState } from 'react'
import type { Task } from '../../../shared/contract'
import { mergeFailureOutput } from '../../../shared/merges'
import { manualMergeLine, sensitiveMergeApproval } from '../../../shared/review'

export function ManualMerge({ task, sparky = true, today }: { task: Task; sparky?: boolean; today?: number }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sensitive = sensitiveMergeApproval(task)
  const approve = async () => {
    if (busy || !sensitive) return
    setBusy(true)
    setError('')
    try { await window.perkos.tasks.mergeDecision(task.id, sensitive.request, true) }
    catch (error) { setError(String(error)) }
    finally { setBusy(false) }
  }
  const line = manualMergeLine(task, sparky, today)
  if (!line || !task.pr || task.status === 'Done') return null
  return <div className="merge-approval" role="status" onClick={event => event.stopPropagation()}>
    <span className="board-card-review" title={mergeFailureOutput(task)}>{sensitive ? 'Approval required for ' + sensitive.path : line}</span>
    {sensitive && <button type="button" className="primary" disabled={busy} onClick={() => void approve()}>Approve and merge</button>}
    {error && <p role="alert">{error}</p>}
    <button type="button" className="ghost" onClick={() => void window.perkos.openExternal(task.pr!)}>Open pull request on GitHub</button>
  </div>
}
