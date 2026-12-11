import { useEffect, useId, useState } from 'react'
import type { KernelExecutionView } from '../../../shared/kernel-execution'

export function KernelProject({ projectId }: { projectId: string }) {
  const id = useId()
  const [view, setView] = useState<KernelExecutionView>()
  const [task, setTask] = useState('')
  const [revision, setRevision] = useState('1')
  const [runId, setRunId] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const kernel = window.perkos.kernelExecution

  useEffect(() => {
    let live = true
    if (kernel) void kernel.view(projectId).then(result => { if (live) setView(result) }, () => undefined)
    return () => { live = false }
  }, [kernel, projectId])

  if (!view?.available) return null
  function run(action: () => Promise<void>): void {
    setBusy(true)
    setMessage('')
    void action().then(() => kernel.view(projectId)).then(setView, (error: unknown) => {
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
      {view.runs.map(item => <li key={item.runId}>{item.runId} · {item.state ?? 'Waiting for Kernel history'}
        {item.problem === 'access' && ' · Access refused'}
        {item.problem === 'cursor' && <> · Event cursor requires reconciliation <button type="button" className="ghost" disabled={busy}
          onClick={() => run(() => kernel.follow(projectId, item.runId, true))}>Replay Kernel history</button></>}
        {item.problem === 'connection' && ' · Reconnecting'}</li>)}
    </ul>}
    <button type="button" className="ghost" disabled={busy} onClick={() => run(async () => {})}>Refresh Kernel status</button>
    {message && <p role="status">{message}</p>}
  </section>
}
