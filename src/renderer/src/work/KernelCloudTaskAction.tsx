import { useEffect, useRef, useState } from 'react'
import { watchVisiblePolling } from '../visible-polling'
import type { KernelCloudBoardView, KernelCloudReviewPlan, KernelCloudReviewSelection } from '../../../shared/kernel-execution'

const refreshMs = 5000

function CloudReviewPlan({ projectId, taskId }: { projectId: string; taskId: string }) {
  const sequence = useRef(0)
  const [plan, setPlan] = useState<KernelCloudReviewPlan>()
  const [status, setStatus] = useState<'loading' | 'unavailable'>()
  useEffect(() => {
    const stop = window.perkos.onEvent?.(event => {
      if (event.type === 'account' || (event.type === 'kernel-execution/view-changed' && event.cloudReview && event.projectId === projectId)) {
        sequence.current++
        setPlan(undefined)
        setStatus(current => current === 'loading' ? 'unavailable' : undefined)
      }
    })
    return () => { sequence.current++; stop?.() }
  }, [projectId])

  const open = async (selection?: KernelCloudReviewSelection) => {
    const ticket = ++sequence.current
    setPlan(undefined)
    setStatus('loading')
    let result: KernelCloudReviewPlan | undefined
    try { result = await window.perkos.kernelExecution.openCloudReviewPlan(projectId, taskId, selection) }
    catch { /* The core can withdraw access during a read. */ }
    if (ticket !== sequence.current) return
    setPlan(result)
    setStatus(result ? undefined : 'unavailable')
  }
  const previous = plan?.previousRevision
  return <section aria-label="Cloud Review plan">
    <button type="button" disabled={status === 'loading'} onClick={() => void open()}>Open latest plan</button>
    {status === 'loading' && <p role="status">Opening the Cloud Review plan…</p>}
    {status === 'unavailable' && <p role="status">The Cloud Review plan is unavailable.</p>}
    {plan && <>
      <h4>Plan revision {plan.revision}</h4>
      <pre className="work-text">{plan.text}</pre>
      {previous !== undefined && <button type="button" onClick={() =>
        void open({ generation: plan.generation, revision: previous })}>Open revision {previous}</button>}
      <button type="button" onClick={() => setPlan(undefined)}>Close plan</button>
    </>}
  </section>
}

export function KernelCloudTaskAction({ projectId, taskId, held }: { projectId: string; taskId: string; held: boolean }) {
  const [view, setView] = useState<KernelCloudBoardView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (busy || typeof window.perkos.kernelExecution?.cloudBoard !== 'function') return
    return watchVisiblePolling(() => {
      let active = true
      let timer: number | undefined
      const refresh = async () => {
        try {
          const next = await window.perkos.kernelExecution.cloudBoard(projectId, taskId)
          if (!active) return
          setView(next)
          setError(false)
          if (next?.state === 'pending' || next?.state === 'committed' || next?.state === 'unavailable') {
            timer = window.setTimeout(() => { void refresh() }, refreshMs)
          }
        } catch {
          if (!active) return
          setView(previous => held || previous ? { state: 'unavailable' } : undefined)
          if (held) {
            setError(true)
            timer = window.setTimeout(() => { void refresh() }, refreshMs)
          }
        }
      }
      void refresh()
      return () => { active = false; window.clearTimeout(timer) }
    })
  }, [projectId, taskId, held, busy])

  const state = view?.state
  if (!state && !held) return null
  const retryHistory = state === 'committed' && view?.run?.problem === 'access'
  const submit = async () => {
    if (!view?.revision) return
    setBusy(true)
    setError(false)
    try { setView(await window.perkos.kernelExecution.startCloudBoard(projectId, taskId, view.revision)) }
    catch { setError(true) }
    finally { setBusy(false) }
  }
  return <>
    {(state === 'ready' || state === 'pending' || retryHistory) && <button type="button" className="primary" disabled={busy}
      onClick={() => void submit()}>{retryHistory ? 'Retry Cloud history' : state === 'ready' ? 'Start Cloud' : 'Retry Cloud start'}</button>}
    {busy && retryHistory && <p className="task-summary-line" role="status">Reconnecting to Cloud history.</p>}
    {((busy && !retryHistory) || state === 'pending') && <p className="task-summary-line" role="status">Held for Cloud admission. Receipt pending.</p>}
    {state === 'unavailable' && <p className="task-summary-line" role="status">Cloud binding unavailable.{held && ' The card stays held while the receipt is unresolved.'}</p>}
    {state === 'rejected' && <p className="task-summary-line" role="status">Cloud rejected this start. The card stays held for reconciliation.</p>}
    {view?.run && <p className="task-summary-line" role="status">
      {view.run.problem ? 'Last confirmed Cloud run state' : 'Cloud run'} {view.run.state} · <code>{view.run.runId}</code> · Attempt <code>{view.run.attemptId}</code>
    </p>}
    {view?.run?.problem === 'connection' && <p className="task-summary-line" role="status">Waiting for a current Cloud update.</p>}
    {view?.run?.problem === 'access' && <p className="task-summary-line" role="status">Cloud stopped allowing this connection.</p>}
    {view?.run?.problem === 'cursor' && <p className="task-summary-line" role="status">The Cloud event stream needs reconciliation.</p>}
    {view?.receiptId && <p className="task-summary-line">Cloud receipt <code>{view.receiptId}</code></p>}
    {state === 'committed' && view?.run && !view.run.problem && typeof window.perkos.kernelExecution?.openCloudReviewPlan === 'function' &&
      <CloudReviewPlan key={projectId + '/' + taskId} projectId={projectId} taskId={taskId} />}
    {error && <p className="error-line" role="alert">Could not confirm the Cloud action. Reopen the card to check the binding and receipt.</p>}
  </>
}
