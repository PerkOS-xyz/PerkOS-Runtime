import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { agoText } from '../../../shared/recap'
import type { SparkyCard } from '../../../shared/sparky-status'
import { ProposalCard } from '../chat/ProposalCard'

export type InboxViewAction = {
  id: string
  label: string
  requiresFeedback?: boolean
  offersAutoRun?: boolean
  disabledReason?: string
}

export type InboxViewRow = {
  id: string
  title: string
  business?: string
  project?: string
  task?: { code: string; name: string }
  computer: string
  since: number
  detail?: string
  evidence?: readonly { label: string; text: string }[]
  proposal?: Extract<SparkyCard, { kind: 'proposal' }>
  guidance?: string
  actions?: readonly InboxViewAction[]
  destinations?: readonly { id: string; label: string }[]
}

export type InboxViewSnapshot = {
  rows: readonly InboxViewRow[]
  loading?: boolean
  unavailableComputers?: readonly string[]
}

type DecisionInput = { feedback?: string; autoRun?: boolean }

export type InboxViewProps = {
  snapshot: InboxViewSnapshot
  onAction: (row: InboxViewRow, action: InboxViewAction, input: DecisionInput) => void | Promise<void>
  onNavigate: (row: InboxViewRow, destinationId: string) => void
  onRetry: () => void
}

function InboxItem({ row, onAction, onNavigate }: Pick<InboxViewProps, 'onAction' | 'onNavigate'> & { row: InboxViewRow }) {
  const titleId = useId()
  const feedbackId = useId()
  const [feedback, setFeedback] = useState('')
  const [autoRun, setAutoRun] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const actions = row.actions ?? []
  const destinations = row.destinations ?? []
  const requiresFeedback = actions.some(action => action.requiresFeedback && !action.disabledReason)
  const offersAutoRun = actions.some(action => action.offersAutoRun && !action.disabledReason)

  async function decide(action: InboxViewAction) {
    const note = feedback.trim()
    if (submitting.current || action.disabledReason || (action.requiresFeedback && !note)) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await onAction(row, action, {
        ...(action.requiresFeedback ? { feedback: note } : {}),
        ...(action.offersAutoRun ? { autoRun } : {}),
      })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <li className="inbox-row" data-inbox-row={row.id} tabIndex={-1} aria-labelledby={titleId}>
    <h2 id={titleId}>{row.title}</h2>
    <p className="inbox-context">
      {row.business && <span>{row.business}</span>}
      {row.project && <span>{row.project}</span>}
      {row.task && <span>{row.task.code} · {row.task.name}</span>}
      <span>{row.computer}</span>
      <time dateTime={new Date(row.since).toISOString()}>{agoText(row.since, Date.now())}</time>
    </p>
    {row.detail && <details>
      <summary>Request details</summary>
      <p className="inbox-copy">{row.detail}</p>
    </details>}
    {row.evidence && row.evidence.length > 0 && <details>
      <summary>Review evidence</summary>
      <dl>
        {row.evidence.map(({ label, text }, index) => <React.Fragment key={index}>
          <dt>{label}</dt>
          <dd className="inbox-copy">{text}</dd>
        </React.Fragment>)}
      </dl>
    </details>}
    {row.proposal && <details>
      <summary>Proposal preview</summary>
      <ProposalCard proposal={row.proposal} at={row.since} active={false} blockedReason={undefined} onDecision={() => {}} />
    </details>}
    {row.guidance && <p className="inbox-copy">{row.guidance}</p>}
    {requiresFeedback && <div className="inbox-feedback">
      <label htmlFor={feedbackId}>Feedback (required to send back)</label>
      <textarea id={feedbackId} required value={feedback} disabled={busy} onChange={event => setFeedback(event.target.value)} />
    </div>}
    {offersAutoRun && <label className="inbox-auto-run">
      <input type="checkbox" checked={autoRun} disabled={busy} onChange={event => setAutoRun(event.target.checked)} />
      Start work automatically after approval
    </label>}
    {actions.length + destinations.length > 0 && <div className="inbox-controls">
      {actions.map(action => <InboxActionButton key={action.id} action={action} busy={busy}
        feedbackMissing={Boolean(action.requiresFeedback && !feedback.trim())} onClick={() => void decide(action)} />)}
      {destinations.map(destination => <button key={destination.id} type="button" className="ghost"
        onClick={() => onNavigate(row, destination.id)}>{destination.label}</button>)}
    </div>}
    {busy && <p role="status">Submitting decision…</p>}
    {error && <p className="inbox-error" role="alert">{error}</p>}
  </li>
}

function InboxActionButton({ action, busy, feedbackMissing, onClick }: {
  action: InboxViewAction
  busy: boolean
  feedbackMissing: boolean
  onClick: () => void
}) {
  const reasonId = useId()
  return <div className="inbox-action">
    <button type="button" className="ghost" aria-disabled={busy || Boolean(action.disabledReason) || feedbackMissing}
      aria-describedby={action.disabledReason ? reasonId : undefined} onClick={onClick}>{action.label}</button>
    {action.disabledReason && <span id={reasonId}>{action.disabledReason}</span>}
  </div>
}

export function InboxView({ snapshot, onAction, onNavigate, onRetry }: InboxViewProps) {
  const headingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const previousRows = useRef(snapshot.rows)
  const focusedRow = useRef<string | undefined>(undefined)
  const { rows, loading, unavailableComputers } = snapshot
  const incomplete = Boolean(unavailableComputers?.length)

  useLayoutEffect(() => {
    const id = focusedRow.current
    const previousIndex = previousRows.current.findIndex(row => row.id === id)
    if (previousIndex >= 0 && !rows.some(row => row.id === id)) {
      focusedRow.current = undefined
      const active = document.activeElement
      if (active === document.body || list.current?.contains(active)) {
        const nextId = previousRows.current.slice(previousIndex + 1).find(oldRow =>
          rows.some(row => row.id === oldRow.id))?.id
        const nextIndex = rows.findIndex(row => row.id === nextId)
        const next = list.current?.children.item(nextIndex) as HTMLLIElement | null | undefined
        const target = next ?? heading.current
        target?.focus()
      }
    }
    previousRows.current = rows
  }, [rows])

  return <section className="inbox-view" aria-labelledby={headingId}>
    <h1 id={headingId} ref={heading} tabIndex={-1}>Inbox</h1>
    {loading && <p role="status">Checking for pending decisions…</p>}
    {incomplete && <div className="inbox-incomplete">
      <p role="status">Could not check {unavailableComputers?.join(', ')}.</p>
      <button type="button" className="ghost" disabled={loading} onClick={onRetry}>Retry</button>
    </div>}
    {rows.length === 0 && !loading && <p>{incomplete ? 'No pending decisions from the computers checked.' : 'No pending decisions.'}</p>}
    <ol ref={list} className="inbox-list" role="list"
      onFocus={event => { focusedRow.current = (event.target as HTMLElement).closest<HTMLElement>('[data-inbox-row]')?.dataset.inboxRow }}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focusedRow.current = undefined
      }}>
      {rows.map(row => <InboxItem key={row.id} row={row} onAction={onAction} onNavigate={onNavigate} />)}
    </ol>
  </section>
}
