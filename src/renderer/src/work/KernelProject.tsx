import { useEffect, useId, useRef, useState } from 'react'
import { kernelRunCanRetry, type KernelAdmissionView, type KernelCloudStagingApproval, type KernelCloudTransferPreview, type KernelExecutionView, type KernelRetryDetails } from '../../../shared/kernel-execution'

export function KernelProject({ projectId }: { projectId: string }) {
  const id = useId()
  const [projectView, setProjectView] = useState<{ projectId: string; view: KernelExecutionView }>()
  const [cloudPreviewSession, setCloudPreviewSession] = useState(0)
  const readView = useRef<() => Promise<void>>(undefined)
  const [task, setTask] = useState('')
  const [revision, setRevision] = useState('1')
  const [runId, setRunId] = useState('')
  const [retrying, setRetrying] = useState<{
    projectId: string
    runId: string
    details?: KernelRetryDetails
  }>()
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
      if (event.type === 'account' || event.type === 'knowledge/privacy') setCloudPreviewSession(value => value + 1)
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
  const canRetry = typeof kernel.retry === 'function'
  const pending = view.admissions.filter(admission => admission.state === 'pending')
  const retries = new Map<string, KernelAdmissionView>()
  const retrySources = new Map<string, string>()
  for (const admission of view.admissions) {
    if (!admission.retryOfRunId || admission.state === 'rejected') continue
    retries.set(admission.retryOfRunId, admission)
    if (admission.state === 'committed' && admission.runId) retrySources.set(admission.runId, admission.retryOfRunId)
  }

  function run(action: () => Promise<void>): void {
    setBusy(true)
    setMessage('')
    const read = readView.current
    void action().then(() => read?.()).catch((error: unknown) => {
      if (readView.current === read) setMessage(error instanceof Error ? error.message : String(error))
    }).finally(() => setBusy(false))
  }

  function openRetry(originalRunId: string): void {
    setRetrying(undefined)
    const read = readView.current
    run(async () => {
      const details = await kernel.retryDetails?.(projectId, originalRunId)
      if (readView.current === read) setRetrying({ projectId, runId: originalRunId, details: details ?? undefined })
    })
  }

  function retry(originalRunId: string, taskId: string, taskRevision: number): void {
    const read = readView.current
    run(async () => {
      const result = await kernel.retry(projectId, originalRunId, taskId, taskRevision)
      if (readView.current !== read) return
      setRetrying(undefined)
      if (result.state === 'rejected') setMessage('Kernel rejected the retry. Open it again to check the current task revision.')
    })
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
    {pending.length > 0 && <ul aria-label="Pending Kernel admissions">
      {pending.map(({ taskId, taskRevision, retryOfRunId }) =>
        <li key={JSON.stringify([taskId, taskRevision, retryOfRunId])}>{taskId} · Revision {taskRevision} · Receipt pending
          {retryOfRunId && <> · Retry of <code>{retryOfRunId}</code>
            {canRetry && <button type="button" className="ghost" disabled={busy}
              onClick={() => retry(retryOfRunId, taskId, taskRevision)}>Recover retry receipt</button>}
          </>}
        </li>)}
    </ul>}
    {view.runs.length > 0 && <ul aria-label="Tracked Kernel runs">
      {view.runs.map(item => {
        const source = retrySources.get(item.runId)
        const next = retries.get(item.runId)
        const offerRetry = canRetry && next === undefined && kernelRunCanRetry(item)
        const editing = retrying?.projectId === projectId && retrying.runId === item.runId
        return <li key={item.runId}>{item.runId} · {item.problem && item.state && 'Last confirmed state '}{item.state ?? 'Waiting for Kernel history'}
          {item.attemptId && <> · Attempt <code>{item.attemptId}</code></>}
          {item.problem === 'access' && ' · Access refused'}
          {item.problem === 'cursor' && <> · Event cursor requires reconciliation <button type="button" className="ghost" disabled={busy}
            onClick={() => run(() => kernel.follow(projectId, item.runId, true))}>Replay Kernel history</button></>}
          {item.problem === 'connection' && ' · Reconnecting'}
          {source && <> · Retry of <code>{source}</code></>}
          {next?.state === 'committed' && next.runId && <> · Retried as <code>{next.runId}</code></>}
          {offerRetry && (editing
            ? <KernelRetryForm knownTask={retrying.details?.taskId ?? item.taskId} knownRevision={retrying.details?.taskRevision}
              busy={busy} cancel={() => setRetrying(undefined)}
              submit={(taskId, taskRevision) => retry(item.runId, taskId, taskRevision)} />
            : <button type="button" className="ghost" disabled={busy}
              onClick={() => openRetry(item.runId)}>Retry run</button>)}
        </li>
      })}
    </ul>}
    <button type="button" className="ghost" disabled={busy} onClick={() => run(async () => {})}>Refresh Kernel status</button>
    {view.cloudTransferPreview && window.runtimeLifecycle && <button type="button" className="ghost" disabled={busy}
      onClick={() => run(async () => {
        if (await kernel.provisionCloudReservationKey(projectId)) setMessage('Cloud reservation key saved. Restart Runtime to load it.')
      })}>Install Cloud reservation key</button>}
    {message && <p role="status">{message}</p>}
    {view.cloudTransferPreview && <CloudTransferPreview key={JSON.stringify([projectId, cloudPreviewSession])} projectId={projectId}
      reservationAvailable={view.cloudTransferReservation === true} />}
  </section>
}

function KernelRetryForm({ knownTask, knownRevision, busy, cancel, submit }: {
  knownTask?: string
  knownRevision?: number
  busy: boolean
  cancel: () => void
  submit: (taskId: string, revision: number) => void
}) {
  const id = useId()
  const [task, setTask] = useState('')
  const [revision, setRevision] = useState('')
  const taskId = knownTask ?? task.trim()
  const taskRevision = knownRevision ?? Number(revision)
  const ready = !busy && taskId !== '' && Number.isSafeInteger(taskRevision) && taskRevision > 0
  return <form className="field" aria-label="Retry Kernel run" onSubmit={event => {
    event.preventDefault()
    if (ready) submit(taskId, taskRevision)
  }}>
    <p>The retry starts a new run using this project’s Kernel configuration.</p>
    <label htmlFor={id + '-task'}>Retry task ID</label>
    <input id={id + '-task'} value={knownTask ?? task} readOnly={knownTask !== undefined} autoFocus={knownTask === undefined} required
      onChange={event => setTask(event.target.value)} />
    <label htmlFor={id + '-revision'}>Current task revision</label>
    <input id={id + '-revision'} type="number" min={1} value={knownRevision ?? revision} readOnly={knownRevision !== undefined}
      autoFocus={knownTask !== undefined && knownRevision === undefined} required
      onChange={event => setRevision(event.target.value)} />
    <div>
      <button type="submit" className="ghost" autoFocus={knownRevision !== undefined} disabled={!ready}>Start retry</button>
      <button type="button" className="ghost" disabled={busy} onClick={cancel}>Cancel retry</button>
    </div>
  </form>
}

function CloudStagingApproval({ projectId, revision, archiveLoaded, disabled }: {
  projectId: string; revision: string; archiveLoaded: boolean; disabled: boolean
}) {
  const [result, setResult] = useState<KernelCloudStagingApproval>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(undefined), Math.max(0, result.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [result])

  async function act(action: 'open' | 'check') {
    setBusy(true)
    setError('')
    setResult(undefined)
    try { setResult(await window.perkos.kernelExecution.cloudStagingApproval(projectId, revision, action)) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  return <div>
    {archiveLoaded && <button type="button" className="ghost" disabled={disabled || busy}
      onClick={() => void act('open')}>Approve staging in browser</button>}
    <button type="button" className="ghost" disabled={disabled || busy}
      onClick={() => void act('check')}>Check staging approval</button>
    {result?.state === 'opened' && <p role="status">Approve staging in the browser, then return here to check.</p>}
    {result?.state === 'verified' && <p role="status">Destination staging approval verified for this task revision.</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}

function CloudTransferPreview({ projectId, reservationAvailable }: { projectId: string; reservationAvailable: boolean }) {
  const [preview, setPreview] = useState<KernelCloudTransferPreview>()
  const [busy, setBusy] = useState(false)
  const [reserving, setReserving] = useState<string>()
  const [archiveApprovalOpened, setArchiveApprovalOpened] = useState(false)
  const [materializationApprovalOpened, setMaterializationApprovalOpened] = useState<{ revision: string; stagedReceiptId: string }>()
  const [activationApprovalOpened, setActivationApprovalOpened] = useState<{ revision: string; receiptId: string }>()
  const [cancelling, setCancelling] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const kernel = window.perkos.kernelExecution

  async function show(): Promise<void> {
    setBusy(true)
    setError('')
    setNotice('')
    setArchiveApprovalOpened(false)
    setMaterializationApprovalOpened(undefined)
    setActivationApprovalOpened(undefined)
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

  async function selectTask(revision: string): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const result = await kernel.selectCloudTransferTask(projectId, revision)
      if (result) setPreview(await kernel.previewCloudTransfer(projectId))
    } catch (error) {
      setPreview(undefined)
      setError(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }

  async function openArchiveApproval(revision: string): Promise<void> {
    setBusy(true)
    setError('')
    try { setArchiveApprovalOpened(await kernel.openCloudArchiveApproval(projectId, revision)) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function loadArchive(revision: string): Promise<void> {
    setBusy(true)
    setError('')
    setPreview(current => current && { ...current, archiveLoaded: undefined })
    try {
      if (await kernel.loadCloudTransferArchive(projectId, revision)) setPreview(await kernel.previewCloudTransfer(projectId))
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function stage(revision: string): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await kernel.stageCloudTransferArchive(projectId, revision)
      setPreview(await kernel.previewCloudTransfer(projectId))
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      const current = await kernel.previewCloudTransfer(projectId).catch(() => undefined)
      setPreview(current?.taskSelection?.revision === revision ? current : undefined)
    } finally { setBusy(false) }
  }

  async function openMaterializationApproval(revision: string, stagedReceiptId: string): Promise<void> {
    setBusy(true)
    setError('')
    setMaterializationApprovalOpened(undefined)
    try {
      await kernel.openCloudMaterializationApproval(projectId, revision, stagedReceiptId)
      setMaterializationApprovalOpened({ revision, stagedReceiptId })
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function openActivationApproval(revision: string, receiptId: string): Promise<void> {
    setBusy(true)
    setError('')
    setActivationApprovalOpened(undefined)
    try {
      await kernel.openCloudActivationApproval(projectId, revision, receiptId)
      setActivationApprovalOpened({ revision, receiptId })
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function submitDestination(revision: string, submit: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setError('')
    setMaterializationApprovalOpened(undefined)
    setActivationApprovalOpened(undefined)
    try { await submit() }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally {
      const current = await kernel.previewCloudTransfer(projectId).catch(() => undefined)
      setPreview(current?.taskSelection?.revision === revision ? current : undefined)
      setBusy(false)
    }
  }

  const reservation = preview?.reservation
  const taskSelection = preview?.taskSelection
  const staging = preview?.staging
  const materialization = preview?.materialization
  const activation = preview?.activation
  const showArchiveControls = staging?.state !== 'staged' ||
    (preview?.activationAvailable && activation?.state !== 'activated' && activation?.state !== 'needs-recovery')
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
      {reservation?.state === 'pending-import' && <>
        <p role="status">Cloud destination reserved. Import pending in the last receipt. Receipt <code>{reservation.receiptId}</code></p>
        {taskSelection ? <>
          <p>Archived task <code>{taskSelection.taskId}</code> · Revision {taskSelection.taskRevision}</p>
          {taskSelection.selected ? <>
            {preview.staging?.state !== 'staged' && <p role="status">{preview.archiveLoaded
              ? 'The source confirmed the export. Staging requires separate approval.'
              : 'Task selected on this computer. Export requires separate approval.'}</p>}
            {showArchiveControls && preview.archiveApprovalAvailable && !preview.archiveLoaded &&
              <button type="button" className="ghost" disabled={busy} onClick={() => void openArchiveApproval(taskSelection.revision)}>
                Approve export in browser
              </button>}
            {showArchiveControls && archiveApprovalOpened && !preview.archiveLoaded && <p role="status">Finish signing in the browser, then load the approved archive.</p>}
            {showArchiveControls && preview.archiveAvailable && !preview.archiveLoaded && <button type="button" className="ghost" disabled={busy}
              onClick={() => void loadArchive(taskSelection.revision)}>Load approved archive</button>}
            {staging?.state === 'staged'
              ? <>
                <p role="status">Archive staged at the destination. Receipt <code>{staging.receiptId}</code></p>
                {preview.materializationApprovalAvailable && <button type="button" className="ghost" disabled={busy}
                  onClick={() => void openMaterializationApproval(taskSelection.revision, staging.receiptId)}>
                  Approve materialization in browser
                </button>}
                {preview.materializationApprovalAvailable && materializationApprovalOpened?.revision === taskSelection.revision &&
                  materializationApprovalOpened.stagedReceiptId === staging.receiptId &&
                  <p role="status">Finish signing in the browser, then materialize the staged task.</p>}
                {preview.materializationAvailable && <>
                  {materialization?.state === 'materialized'
                    ? <>
                        <p role="status">Task materialized at the destination. Receipt <code>{materialization.receiptId}</code>.
                          {activation?.state !== 'activated' && ' Activation requires separate approval.'}
                        </p>
                        {preview.activationApprovalAvailable && preview.archiveLoaded &&
                          activation?.state !== 'activated' && activation?.state !== 'needs-recovery' && <>
                          <button type="button" className="ghost" disabled={busy}
                            onClick={() => void openActivationApproval(taskSelection.revision, materialization.receiptId)}>
                            Approve activation in browser
                          </button>
                          {activationApprovalOpened?.revision === taskSelection.revision &&
                            activationApprovalOpened.receiptId === materialization.receiptId &&
                            <p role="status">Finish signing in the browser, then activate the task at the destination.</p>}
                        </>}
                        {activation?.state === 'activated'
                          ? <p role="status">Task activated at the destination. Receipt <code>{activation.receiptId}</code>.</p>
                          : activation?.state === 'needs-recovery'
                            ? <p role="status">Restore the original activation record.</p>
                            : preview.activationAvailable && preview.archiveLoaded && <button type="button" className="ghost" disabled={busy}
                              onClick={() => void submitDestination(taskSelection.revision,
                                () => kernel.activateCloudTransferTask(projectId, taskSelection.revision, materialization.receiptId))}>
                              {activation?.state === 'request-started' ? 'Recover activation receipt' : 'Activate task at destination'}
                            </button>}
                      </>
                    : preview.materialization?.state === 'needs-recovery'
                      ? <p role="status">Restore the original materialization record.</p>
                      : preview.materializationNeedsArchive && !preview.archiveLoaded
                        ? <button type="button" className="ghost" disabled={busy || !preview.archiveAvailable}
                          onClick={() => void loadArchive(taskSelection.revision)}>Reload exact approved archive</button>
                        : <button type="button" className="ghost" disabled={busy}
                          onClick={() => void submitDestination(taskSelection.revision,
                            () => kernel.materializeCloudTransferTask(projectId, taskSelection.revision, staging.receiptId))}>
                          {preview.materialization?.state === 'request-started' ? 'Recover materialization receipt' : 'Materialize staged task'}
                        </button>}
                </>}
              </>
              : preview.stagingApprovalAvailable && <>
                <CloudStagingApproval key={taskSelection.revision} projectId={projectId}
                  revision={taskSelection.revision} archiveLoaded={preview.archiveLoaded === true} disabled={busy} />
                {preview.staging?.state === 'request-started' && <p role="status">Kernel has yet to confirm staging.</p>}
                {preview.staging?.state === 'needs-recovery'
                  ? <p role="status">Restore the original archive and local staging record.</p>
                  : preview.archiveLoaded && <button type="button" className="ghost" disabled={busy}
                    onClick={() => void stage(taskSelection.revision)}>{preview.staging?.state === 'request-started'
                      ? 'Recover staging receipt' : 'Stage approved archive'}</button>}
              </>}
          </>
            : <button type="button" className="ghost" disabled={busy} onClick={() => void selectTask(taskSelection.revision)}>
              Select archived task
            </button>}
        </> : <p>Waiting for an archived task registered for this reservation.</p>}
      </>}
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
