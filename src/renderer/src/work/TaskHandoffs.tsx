import { useEffect, useRef, useState } from 'react'
import type { Task } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, type DeskHandoffDecision, type DeskHandoffState, type DeskHandoffView } from '../../../shared/desk-handoff'

const LABELS: Record<DeskHandoffState, string> = {
  pending: 'Pending', accepted: 'Accepted', refused: 'Refused', cancelled: 'Cancelled', expired: 'Expired',
}

const DECISIONS: ReadonlyArray<readonly [DeskHandoffDecision, string]> = [
  ['accepted', 'Accept'], ['refused', 'Refuse'], ['cancelled', 'Cancel handoff'],
]

export function TaskHandoffs({ task }: { task: Task }) {
  const { id, projectId, status, ownerNode, ownerCounter, attempt } = task
  const [view, setView] = useState<DeskHandoffView>()
  const [error, setError] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const requestId = useRef<string | undefined>(undefined)
  const [sender, setSender] = useState('')
  const [recipient, setRecipient] = useState('')
  const [brief, setBrief] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const [budget, setBudget] = useState('')
  const runId = attempt?.runId

  useEffect(() => {
    let alive = true
    let expiry: ReturnType<typeof setTimeout> | undefined
    if (window.perkos.tasks.deskHandoffs === undefined) return
    void window.perkos.tasks.deskHandoffs(projectId, id).then(found => {
      if (!alive) return
      setView(found)
      const next = Math.min(...(found?.handoffs ?? []).filter(item => item.state === 'pending').map(item => item.expiresAt))
      if (Number.isFinite(next)) expiry = setTimeout(() => setRefresh(count => count + 1), Math.max(1, next - Date.now()))
    }, (failure: unknown) => {
      if (alive) setError(failure instanceof Error ? failure.message : String(failure))
    })
    return () => { alive = false; clearTimeout(expiry) }
  }, [projectId, id, status, ownerNode, ownerCounter, runId, refresh])

  if (view === undefined || view.handoffs.length === 0 && (view.senders.length === 0 || view.recipients.length === 0)) return null
  const fromSeat = view.senders.find(seat => seat.id === sender)?.id ?? view.senders[0]?.id ?? ''
  const toSeat = view.recipients.find(seat => seat.id === recipient)?.id ?? ''
  const tokenBudget = budget === '' ? undefined : Number(budget)
  const budgetValid = tokenBudget === undefined || Number.isSafeInteger(tokenBudget) && tokenBudget > 0 && tokenBudget <= DESK_HANDOFF_LIMITS.tokenBudget
  const save = (action: () => Promise<unknown>, after?: () => void) => {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError(undefined)
    void action().then(() => after?.(), (failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure))
    }).finally(() => { saving.current = false; setBusy(false); setRefresh(count => count + 1) })
  }
  const offer = () => {
    const active = view.attempt
    if (!active || !fromSeat || !toSeat || !brief.trim() || !acceptance.trim() || !budgetValid) return
    const request = requestId.current ??= crypto.randomUUID()
    save(() => window.perkos.tasks.offerDeskHandoff(projectId, id, {
      requestId: request, runId: active.runId, fromSeat, toSeat, brief, acceptance,
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
    }), () => {
      requestId.current = undefined
      setRecipient(''); setBrief(''); setAcceptance(''); setBudget('')
    })
  }
  return <section className="field" aria-label="Desk handoffs">
    <h3>Desk handoffs</h3>
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    {view.handoffs.map(record => <details key={record.requestId}>
      <summary>{record.from.name} to {record.to.name} · Attempt {record.runNumber} · {LABELS[record.state]}</summary>
      <p>{record.brief}</p>
      <p>Accept when {record.acceptance}</p>
      {record.tokenBudget !== undefined && <p>Proposed token budget {record.tokenBudget.toLocaleString()}</p>}
      {record.state === 'pending' && <div className="dialog-actions">
        {DECISIONS.map(([decision, label]) => <button key={decision} type="button" className={decision === 'accepted' ? 'primary' : 'ghost'}
          disabled={busy} onClick={() => save(() => window.perkos.tasks.decideDeskHandoff(projectId, id, record.requestId, decision))}>{label}</button>)}
      </div>}
    </details>)}
    {view.attempt !== undefined && view.senders.length > 0 && view.recipients.length > 0 && <details>
      <summary>Offer a handoff for attempt {view.attempt.runNumber}</summary>
      <label className="field">From<select value={fromSeat} disabled={busy} onChange={event => setSender(event.currentTarget.value)}>
        {view.senders.map(seat => <option key={seat.id} value={seat.id}>{seat.name} · {seat.agentName}</option>)}
      </select></label>
      <label className="field">To<select value={toSeat} disabled={busy} onChange={event => setRecipient(event.currentTarget.value)}>
        <option value="">Choose the recipient</option>
        {view.recipients.map(seat => <option key={seat.id} value={seat.id}>{seat.name} · {seat.agentName}</option>)}
      </select></label>
      <label className="field">Brief<textarea value={brief} disabled={busy} maxLength={DESK_HANDOFF_LIMITS.brief} onChange={event => setBrief(event.currentTarget.value)} /></label>
      <label className="field">Acceptance criteria<textarea value={acceptance} disabled={busy} maxLength={DESK_HANDOFF_LIMITS.acceptance} onChange={event => setAcceptance(event.currentTarget.value)} /></label>
      <label className="field">Proposed token budget <span className="field-hint">(optional)</span>
        <input type="number" min="1" max={DESK_HANDOFF_LIMITS.tokenBudget} value={budget} disabled={busy} onChange={event => setBudget(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} /></label>
      <p className="field-hint">The offer expires after 30 minutes. Accepting records your decision for this attempt.</p>
      <button type="button" className="primary" disabled={busy || !fromSeat || !toSeat || !brief.trim() || !acceptance.trim() || !budgetValid} onClick={offer}>Offer handoff</button>
    </details>}
  </section>
}
