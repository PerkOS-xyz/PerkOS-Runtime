import { type ReactNode, useEffect, useState } from 'react'
import type { Task } from '../../../shared/contract'
import { type PendingReviewAgain, type ReviewAgainLookup, reviewAgainRevision } from '../../../shared/review'

export function ReviewAgainActions({ task, eligible, empty }: { task: Task; eligible: boolean; empty: ReactNode }) {
  const { pendingReviewAgain, requestReviewAgain, recoverReviewAgain, discardReviewAgain } = window.perkos.tasks
  const [pending, setPending] = useState<PendingReviewAgain | null>()
  const [outcome, setOutcome] = useState<ReviewAgainLookup>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let open = true
    void pendingReviewAgain(task.id).catch(() => undefined).then(saved => {
      if (open) setPending(saved ?? null)
    })
    return () => { open = false }
  }, [task.id, pendingReviewAgain])

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setOutcome(undefined)
    setError(undefined)
    try { await action() }
    catch (failure) { setError((failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')) }
    finally { setBusy(false) }
  }

  const request = () => void run(async () => {
    try { setOutcome(await requestReviewAgain(task.id, await reviewAgainRevision(task))) }
    finally { setPending(await pendingReviewAgain(task.id).catch(() => undefined) ?? null) }
  })

  return (
    <>
      {pending ? (
        <>
          <p className="task-summary-checks">Earlier review request{pending.delivery === undefined ? '' : ` · ${pending.delivery}`}</p>
          <button type="button" className="ghost" disabled={busy}
            onClick={() => void run(async () => setOutcome(await recoverReviewAgain(task.id, pending.requestId)))}>Check earlier review request</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            await discardReviewAgain(task.id, pending.requestId)
            setPending(await pendingReviewAgain(task.id).catch(() => undefined) ?? null)
          })}>Dismiss review request</button>
        </>
      ) : eligible ? (
        <button type="button" className="ghost" disabled={busy || pending === undefined} onClick={request}
          title="Ask for another review of the displayed delivery">Review again</button>
      ) : pending === null && outcome === undefined && error === undefined ? empty : null}
      {outcome?.status === 'requested' && <p role="status" className="task-summary-checks">
        Review requested · {new Date(outcome.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
      </p>}
      {outcome?.status === 'not-recorded' && <p role="status" className="task-summary-checks">The owning computer has no receipt for this request yet.</p>}
      {error !== undefined && <p role="alert" className="error-line">{error}</p>}
    </>
  )
}
