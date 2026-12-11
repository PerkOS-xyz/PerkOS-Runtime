import { useEffect, useId, useRef, useState } from 'react'
import type { KernelCloudTransferPreview, KernelExecutionView } from '../../../shared/kernel-execution'

export function KernelProject({ projectId }: { projectId: string }) {
  const id = useId()
  const [projectView, setProjectView] = useState<{ projectId: string; view: KernelExecutionView }>()
  const readView = useRef<() => Promise<void>>(undefined)
  const [task, setTask] = useState('')
  const [revision, setRevision] = useState('1')
  const [runId, setRunId] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const kernel = window.perkos.kernelExecution

  useEffect(() => {
    if (!kernel) return
    let live = true
    let latest = 0
    const read = async (): Promise<void> => {
      if (!live) return
      const sequence = ++latest
      try {
        const next = await kernel.view(projectId)
        if (live && sequence === latest) setProjectView({ projectId, view: next })
      } catch (error) {
        if (live && sequence === latest) throw error
      }
    }
    readView.current = read
    const stop = window.perkos.onEvent?.(event => {
      if (event.type === 'kernel-execution/view-changed' && event.projectId === projectId) void read().catch(() => undefined)
    })
    void read().catch(() => undefined)
    return () => {
      live = false
      readView.current = undefined
      stop?.()
    }
  }, [kernel, projectId])

  const view = projectView?.projectId === projectId ? projectView.view : undefined
  if (!view?.available) return null
  function run(action: () => Promise<void>): void {
    setBusy(true)
    setMessage('')
    const read = readView.current
    void action().then(() => read?.()).catch((error: unknown) => {
      setMessage(error instanceof Error ? error.message : String(error))
    }).finally(() => setBusy(false))
  }

  return <section aria-label="Kernel execution">
    <h3>Kernel execution</h3>
    <div className="field">
      <label htmlFor={id + '-task'}>Existing Kernel task ID</label>
      <input id={id + '-task'} value={task} onChange={event => setTask(event.target.value)} />
      <label htmlFor={id + '-revision'}>Task revision</label>
      <input id={id + '-revision'} type="number" min={1} value={revision} onChange={event => setRevision(event.target.value)} />
      <button type="button" className="ghost" disabled={busy || !task.trim() || !Number.isSafeInteger(Number(revision)) || Number(revision) < 1}
        onClick={() => run(async () => {
          const result = await kernel.start(projectId, task.trim(), Number(revision))
          if (result.state === 'pending') setMessage('Kernel has not confirmed admission. Retry with the same task and revision.')
          if (result.state === 'rejected') setMessage('Kernel rejected this admission. Check the task and its revision in Kernel.')
        })}>Start in Kernel</button>
    </div>
    <div className="field">
      <label htmlFor={id + '-run'}>Kernel run ID</label>
      <input id={id + '-run'} value={runId} onChange={event => setRunId(event.target.value)} />
      <button type="button" className="ghost" disabled={busy || !runId.trim()}
        onClick={() => run(() => kernel.follow(projectId, runId.trim()))}>Follow run</button>
    </div>
    {view.admissions.some(admission => admission.state === 'pending') && <ul aria-label="Pending Kernel admissions">
      {view.admissions.filter(admission => admission.state === 'pending').map(admission =>
        <li key={admission.taskId + ':' + admission.taskRevision}>{admission.taskId} · Revision {admission.taskRevision} · Receipt pending</li>)}
    </ul>}
    {view.runs.length > 0 && <ul aria-label="Tracked Kernel runs">
      {view.runs.map(item => <li key={item.runId}>{item.runId} · {item.problem && item.state && 'Last confirmed state '}{item.state ?? 'Waiting for Kernel history'}
        {item.attemptId && <> · Attempt <code>{item.attemptId}</code></>}
        {item.problem === 'access' && ' · Access refused'}
        {item.problem === 'cursor' && <> · Event cursor requires reconciliation <button type="button" className="ghost" disabled={busy}
          onClick={() => run(() => kernel.follow(projectId, item.runId, true))}>Replay Kernel history</button></>}
        {item.problem === 'connection' && ' · Reconnecting'}</li>)}
    </ul>}
    <button type="button" className="ghost" disabled={busy} onClick={() => run(async () => {})}>Refresh Kernel status</button>
    {view.cloudTransferPreview && window.runtimeLifecycle && <button type="button" className="ghost" disabled={busy}
      onClick={() => run(async () => {
        if (await kernel.provisionCloudReservationKey(projectId)) setMessage('Cloud reservation key saved. Restart Runtime to load it.')
      })}>Install Cloud reservation key</button>}
    {message && <p role="status">{message}</p>}
    {view.cloudTransferPreview && <CloudTransferPreview key={projectId} projectId={projectId}
      reservationAvailable={view.cloudTransferReservation === true} />}
  </section>
}

function CloudTransferPreview({ projectId, reservationAvailable }: { projectId: string; reservationAvailable: boolean }) {
  const [preview, setPreview] = useState<KernelCloudTransferPreview>()
  const [busy, setBusy] = useState(false)
  const [reserving, setReserving] = useState<string>()
  const [cancelling, setCancelling] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const kernel = window.perkos.kernelExecution

  async function show(): Promise<void> {
    setBusy(true)
    setError('')
    setNotice('')
    setPreview(undefined)
    try { setPreview(await kernel.previewCloudTransfer(projectId)) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function reserve(revision: string): Promise<void> {
    setBusy(true)
    setReserving(revision)
    setNotice('')
    setError('')
    try {
      const receipt = await kernel.reserveCloudTransfer(projectId, revision)
      if (receipt) setPreview(current => current?.revision === revision ? { ...current, reservation: receipt } : current)
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      // After a lost response, refresh the durable state without starting another reservation.
      const current = await kernel.previewCloudTransfer(projectId).catch(() => undefined)
      setPreview(current?.revision === revision ? current : undefined)
    } finally {
      setReserving(undefined)
      setBusy(false)
    }
  }

  async function cancel(revision: string): Promise<void> {
    setCancelling(true)
    setError('')
    try {
      const stopped = await kernel.cancelCloudTransferApproval(projectId, revision)
      if (stopped) {
        setNotice('Cloud reservation approval cancelled.')
        setPreview(current => current?.revision === revision ? { ...current, approvalPending: undefined } : current)
      } else {
        setNotice('Approval is no longer pending.')
        const current = await kernel.previewCloudTransfer(projectId)
        if (current.revision === revision) setPreview(current)
      }
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setCancelling(false) }
  }

  async function confirm(revision: string): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const receipt = await kernel.confirmCloudTransferPreview(projectId, revision)
      if (receipt) setPreview(current => current?.revision === revision ? { ...current, receipt } : current)
    }
    catch (error) {
      setPreview(undefined)
      setError(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }

  const reservation = preview?.reservation
  const recovering = reservation?.state === 'request-started'
  const approval = reserving ?? (preview?.approvalPending ? preview.revision : undefined)
  return <section aria-label="Cloud transfer preview">
    <button type="button" className="ghost" disabled={busy || cancelling}
      onClick={() => void show()}>{preview ? 'Refresh Cloud preview' : 'Preview Cloud transfer'}</button>
    {preview && <>
      <p>{preview.projectName} · {preview.account.chain} · {preview.account.wallet}</p>
      <pre aria-label="Proposed Cloud transfer metadata">{JSON.stringify(preview.metadata, null, 2)}</pre>
      <p>Intent key <code>{preview.key}</code></p>
      {preview.receipt
        ? <p role="status">Transfer intent recorded locally on{' '}
          <time dateTime={preview.receipt.recordedAt}>{new Date(preview.receipt.recordedAt).toLocaleString()}</time>.
          Cloud transfer requires a separate flow.</p>
        : <button type="button" className="ghost" disabled={busy}
          onClick={() => void confirm(preview.revision)}>Record transfer intent</button>}
      {reservation?.state === 'pending-import' && <p role="status">
        Cloud destination reserved. Import pending in the last receipt. Receipt <code>{reservation.receiptId}</code>
      </p>}
      {reservation?.state === 'needs-recovery' && <p role="status">
        Restore the enrolled connection and matching reservation record to recover this transfer.
      </p>}
      {recovering && <p role="status">The source may already be closed to new work. Recover the existing reservation.</p>}
      {preview.receipt && reservationAvailable && !approval && (reservation === undefined || recovering) &&
        <button type="button" className="ghost" disabled={busy || cancelling}
          onClick={() => void reserve(preview.revision)}>{recovering ? 'Recover Cloud reservation' : 'Reserve Cloud destination'}</button>}
    </>}
    {approval && !notice && <>
      <p role="status">Cloud reservation in progress.</p>
      <button type="button" className="ghost" disabled={cancelling} onClick={() => void cancel(approval)}>Cancel approval</button>
    </>}
    {notice && reservation?.state !== 'pending-import' && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
