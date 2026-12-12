import { useEffect, useState } from 'react'
import { buildStopRevision, type BuildStopLookup, type PendingBuildStop } from '../../../shared/build-stop'
import type { Task } from '../../../shared/contract'

export function BuildStopActions({ task, eligible, onPending }: { task: Task; eligible: boolean; onPending: (pending: boolean) => void }) {
  const { pendingBuildStop, requestBuildStop, recoverBuildStop, dismissBuildStop } = window.perkos.tasks
  const [pending, setPending] = useState<PendingBuildStop | null>()
  const [outcome, setOutcome] = useState<BuildStopLookup>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let open = true
    void pendingBuildStop(task.id).catch(() => undefined).then(saved => { if (open) setPending(saved ?? null) })
    return () => { open = false }
  }, [pendingBuildStop, task.id])

  useEffect(() => {
    onPending(Boolean(pending))
    return () => onPending(false)
  }, [onPending, pending])

  const reload = async () => setPending(await pendingBuildStop(task.id).catch(() => undefined) ?? null)
  const perform = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    setOutcome(undefined)
    try { await action() }
    catch (failure) { setError((failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')) }
    finally { setBusy(false) }
  }

  return <>
    {pending ? <>
      <p className="task-summary-checks">Earlier stop request · Attempt {pending.attempt}</p>
      <button type="button" className="ghost" disabled={busy}
        onClick={() => void perform(async () => setOutcome(await recoverBuildStop(task.id, pending.requestId)))}>Check earlier stop request</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => void perform(async () => {
        await dismissBuildStop(task.id, pending.requestId)
        await reload()
      })}>Dismiss stop request</button>
    </> : eligible && <button type="button" className="ghost" disabled={busy || pending === undefined} onClick={() => void perform(async () => {
      const revision = buildStopRevision(task)
      if (revision === undefined) throw new Error('Refresh the task to see which build is running.')
      try { setOutcome(await requestBuildStop(task.id, revision)) }
      finally { await reload() }
    })}>Stop</button>}
    {outcome?.status === 'requested' && <p role="status" className="task-summary-checks">Stop requested{pending === undefined || pending === null ? '' : ` for attempt ${pending.attempt}`}.</p>}
    {outcome?.status === 'not-recorded' && <p role="status" className="task-summary-checks">The owning computer has no receipt for this stop yet.</p>}
    {error !== undefined && <p role="alert" className="error-line">{error}</p>}
  </>
}
