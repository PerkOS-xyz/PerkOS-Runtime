import { useEffect, useRef, useState } from 'react'
import type { LinkedInferenceDeskView } from '../../../shared/contract'

export function LinkedInferenceProject({ projectId, disabled }: { projectId: string; disabled: boolean }) {
  const api = window.runtimeInference
  const [view, setView] = useState<LinkedInferenceDeskView>()
  const [seat, setSeat] = useState('')
  const [computer, setComputer] = useState('')
  const [task, setTask] = useState<{ id: string; reservation: string; selection: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const requestState = useRef({ busy: false, version: 0 })
  const expiresAt = view?.reservation?.expiresAt
  useEffect(() => {
    if (typeof api?.linkedDesk !== 'function') return
    mounted.current = true
    const refresh = () => {
      if (requestState.current.busy) return
      const request = ++requestState.current.version
      void api.linkedDesk(projectId).then(value => {
        if (mounted.current && request === requestState.current.version) setView(value)
      }, () => {})
    }
    refresh()
    const dispose = window.perkos.onEvent(event => {
      if (event.type === 'projects' || event.type === 'bots' || event.type === 'nodes'
        || ((event.type === 'tasks' || event.type === 'tasks/delta') && event.projectId === projectId)) refresh()
    })
    const timer = expiresAt === undefined ? undefined : setTimeout(refresh, Math.max(0, expiresAt - Date.now()))
    return () => {
      mounted.current = false
      requestState.current.version++
      dispose()
      clearTimeout(timer)
    }
  }, [api, projectId, expiresAt])

  if (!api || !view || (!view.enabled && !view.reservation)) return null
  const ready = view.reservation
  const tasks = view.tasks ?? []
  const taskReservation = ready === undefined ? '' : JSON.stringify([ready.nodeId, ready.seatId, ready.model, ready.expiresAt])
  const selectedTask = task?.reservation === taskReservation && tasks.some(option => option.id === task.id && option.selection === task.selection)
    ? task : undefined
  const seatId = view.seats.some(option => option.id === seat) ? seat : view.seats[0]?.id ?? ''
  const nodeId = view.providers.some(option => option.id === computer) ? computer : view.providers[0]?.id ?? ''
  const run = async (action: () => Promise<LinkedInferenceDeskView>) => {
    if (requestState.current.busy) return
    requestState.current.busy = true
    requestState.current.version++
    setError('')
    setBusy(true)
    try {
      const value = await action()
      if (mounted.current) setView(value)
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error ? failure.message : 'Could not check linked inference.')
        await api.linkedDesk(projectId).then(value => { if (mounted.current) setView(value) }, () => {})
      }
    } finally {
      requestState.current.busy = false
      if (mounted.current) setBusy(false)
    }
  }
  return <section aria-label="Linked inference reservation">
    <h3>Linked inference reservation</h3>
    {ready ? <>
      <p>{ready.model} · {ready.requestsLeft} requests left at last check · Ends at {new Date(ready.expiresAt).toLocaleTimeString()}</p>
      <p>{view.seats.find(option => option.id === ready.seatId)?.name} · {view.providers.find(option => option.id === ready.nodeId)?.name} · {ready.contextWindow.toLocaleString()} context tokens</p>
      {ready.releasePending ? <p role="status">The provider has yet to confirm release.</p> : <>
        {typeof api.startLinkedDeskTask === 'function' && tasks.length > 0 && <>
          <label className="field">Task to run with this reservation
            <select value={selectedTask?.id ?? ''} disabled={disabled || busy} onChange={event => {
              const option = tasks.find(candidate => candidate.id === event.target.value)
              setTask(option === undefined ? undefined : { id: option.id, reservation: taskReservation, selection: option.selection })
            }}>
              <option value="">Choose a task</option>
              {tasks.map(option => <option key={option.id} value={option.id}>
                {option.code ? option.code + ' · ' : ''}{option.name}
              </option>)}
            </select>
          </label>
          <button type="button" className="ghost" disabled={disabled || busy || !selectedTask} onClick={() => void run(async () => {
            if (selectedTask === undefined) return view
            const updated = await api.startLinkedDeskTask(projectId, selectedTask.id, selectedTask.selection)
            if (mounted.current) setTask(undefined)
            return updated
          })}>Start selected task</button>
        </>}
        {ready.inUse ? <p role="status">The selected build is using this reservation.</p> :
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(() => api.checkLinkedDesk(projectId))}>Check reservation</button>}
      </>}
      <button type="button" className="ghost" disabled={busy} onClick={() => void run(() => api.releaseLinkedDesk(projectId))}>
        {ready.releasePending ? 'Retry release' : 'Release reservation'}
      </button>
    </> : <>
      <label className="field">Builder seat
        <select value={seatId} disabled={disabled || busy} onChange={event => setSeat(event.target.value)}>
          {view.seats.map(option => <option key={option.id} value={option.id}>{option.name} · {option.agentName}</option>)}
        </select>
      </label>
      <label className="field">Inference computer
        <select value={nodeId} disabled={disabled || busy || !nodeId} onChange={event => setComputer(event.target.value)}>
          {view.providers.length === 0 && <option value="">No encrypted computer link is online</option>}
          {view.providers.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>
      <button type="button" className="ghost" disabled={disabled || busy || !seatId || !nodeId}
        onClick={() => void run(() => api.requestLinkedDesk(projectId, seatId, nodeId))}>
        {busy ? 'Waiting for the inference computer…' : 'Request reservation'}
      </button>
    </>}
    {error && <p role="alert" className="error-line">{error}</p>}
  </section>
}
