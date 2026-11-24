import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PerkosApi } from '../../../shared/contract'
import { pullNumber } from '../../../shared/proof'
import { agoText } from '../../../shared/recap'
import type { SparkyCard } from '../../../shared/sparky-status'
import { ProposalCard } from '../chat/ProposalCard'
import { InboxFollowUpError, type InboxDecisionInput, type InboxViewAction } from './inboxActions'

export type { InboxViewAction } from './inboxActions'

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
  manualMergePr?: string | undefined
}

export type InboxViewSnapshot = {
  rows: readonly InboxViewRow[]
  loading?: boolean
  unavailableComputers?: readonly string[]
}

export type InboxViewProps = {
  snapshot: InboxViewSnapshot
  onAction: (row: InboxViewRow, action: InboxViewAction, input: InboxDecisionInput) => void | Promise<void>
  onNavigate: (row: InboxViewRow, destinationId: string) => void
  onRetry: () => void
  checkPullRequest?: PerkosApi['inbox']['pullRequestState'] | undefined
}

const needsFeedback = (action: InboxViewAction): boolean => action.decision
  ? action.decision.kind === 'task' && action.decision.choice === 'send-back'
  : action.requiresFeedback === true
const canAutoRun = (action: InboxViewAction): boolean => action.decision
  ? action.decision.kind === 'plan'
  : action.offersAutoRun === true

function InboxItem({ row, onAction, onNavigate, followUpPending }: Pick<InboxViewProps, 'onAction' | 'onNavigate'> & {
  row: InboxViewRow
  followUpPending: boolean
}) {
  const titleId = useId()
  const feedbackId = useId()
  const [feedback, setFeedback] = useState('')
  const [autoRun, setAutoRun] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const actions = row.actions ?? []
  const destinations = row.destinations ?? []
  const requiresFeedback = actions.some(action => needsFeedback(action) && !action.disabledReason)
  const offersAutoRun = actions.some(action => canAutoRun(action) && !action.disabledReason)
  const decisionIdentity = JSON.stringify(actions.map(action => action.decision))

  useLayoutEffect(() => {
    setFeedback('')
    setAutoRun(false)
  }, [decisionIdentity])

  async function decide(action: InboxViewAction) {
    const note = feedback.trim()
    if (submitting.current || followUpPending || action.disabledReason || (needsFeedback(action) && !note)) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await onAction(row, action, {
        ...(needsFeedback(action) ? { feedback: note } : {}),
        ...(canAutoRun(action) ? { autoRun } : {}),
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
      {actions.map(action => <InboxActionButton key={action.id} action={action} busy={busy || followUpPending}
        feedbackMissing={needsFeedback(action) && !feedback.trim()} onClick={() => void decide(action)} />)}
      {destinations.map(destination => <button key={destination.id} type="button" className="ghost"
        onClick={() => onNavigate(row, destination.id)}>{destination.label}</button>)}
    </div>}
    {busy && <p role="status">Submitting decision…</p>}
    {error && <p className="inbox-error" role="alert">{error}</p>}
  </li>
}

function InboxFollowUp({ failure, onComplete }: { failure: InboxFollowUpError; onComplete: () => void }) {
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(failure.message)

  async function retry() {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    try {
      await failure.retry()
      onComplete()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <div className="inbox-incomplete">
    <p role="alert">{error}</p>
    <button type="button" className="ghost" disabled={busy} onClick={() => void retry()}>Retry follow-up</button>
  </div>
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

export function InboxView({ snapshot, onAction, onNavigate, onRetry, checkPullRequest }: InboxViewProps) {
  const headingId = useId()
  const manualHeadingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const previousRows = useRef<readonly InboxViewRow[]>([])
  const focusedRow = useRef<string | undefined>(undefined)
  const [followUps, setFollowUps] = useState<ReadonlyMap<string, InboxFollowUpError>>(new Map())
  const { loading, unavailableComputers } = snapshot
  const rows = useMemo(() => snapshot.rows.filter(row => row.manualMergePr === undefined), [snapshot.rows])
  const manual = new Map<string, InboxViewRow>()
  for (const row of snapshot.rows) {
    if (row.manualMergePr && !manual.has(row.manualMergePr)) manual.set(row.manualMergePr, row)
  }
  const urlsKey = [...manual.keys()].sort().join('\n')
  const [pullStates, setPullStates] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (!checkPullRequest || !urlsKey) return
    const urls = urlsKey.split('\n')
    let generation = 0
    const refresh = async () => {
      const current = ++generation
      for (let i = 0; i < urls.length && current === generation; i += 4) {
        const results = await Promise.all(urls.slice(i, i + 4).map(async url => {
          const state = await checkPullRequest(url).catch(() => undefined)
          return [url, state ?? 'UNKNOWN'] as const
        }))
        if (current === generation) setPullStates(previous => {
          const next = new Map(previous)
          for (const [url, state] of results) {
            if (previous.get(url) !== 'MERGED') next.set(url, state)
          }
          return next
        })
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      window.removeEventListener('focus', refresh)
    }
  }, [checkPullRequest, urlsKey])
  const manualLinks = [...manual].filter(([pr]) => !checkPullRequest || ['OPEN', 'UNKNOWN'].includes(pullStates.get(pr) ?? ''))
  const checkingPullRequests = Boolean(checkPullRequest && [...manual.keys()].some(pr => !pullStates.has(pr)))
  const incomplete = Boolean(unavailableComputers?.length)

  const submit: InboxViewProps['onAction'] = async (row, action, input) => {
    try { await onAction(row, action, input) }
    catch (error) {
      if (!(error instanceof InboxFollowUpError)) throw error
      setFollowUps(previous => new Map(previous).set(row.id, error))
    }
  }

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
    {checkingPullRequests && <p role="status">Checking pull requests on GitHub…</p>}
    {manualLinks.length > 0 && <section className="inbox-row inbox-manual-merges" aria-labelledby={manualHeadingId}>
      <h2 id={manualHeadingId}>Pull requests to merge on GitHub</h2>
      <p>Please review these pull requests and merge them if everything looks good.</p>
      <ul>{manualLinks.map(([pr, row]) => {
        const number = pullNumber(pr)
        return <li key={pr}>
          <button type="button" className="link-button" onClick={() => onNavigate(row, pr)}>
            {row.project ? row.project + ' · ' : ''}{number ? 'PR #' + number : 'Open pull request'}
          </button>
          {row.task && <span> — {row.task.name}</span>}
          {pullStates.get(pr) === 'UNKNOWN' && <span> · Status unavailable</span>}
        </li>
      })}</ul>
    </section>}
    {rows.length === 0 && manualLinks.length === 0 && !loading && !checkingPullRequests &&
      <p>{incomplete ? 'No pending decisions from the computers checked.' : 'No pending decisions.'}</p>}
    <ol ref={list} className="inbox-list" role="list"
      onFocus={event => { focusedRow.current = (event.target as HTMLElement).closest<HTMLElement>('[data-inbox-row]')?.dataset.inboxRow }}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focusedRow.current = undefined
      }}>
      {rows.map(row => <InboxItem key={row.id} row={row} onAction={submit} onNavigate={onNavigate}
        followUpPending={followUps.has(row.id)} />)}
    </ol>
    {[...followUps].map(([id, failure]) => <InboxFollowUp key={id} failure={failure} onComplete={() => {
      setFollowUps(previous => {
        const next = new Map(previous)
        next.delete(id)
        return next
      })
    }} />)}
  </section>
}
