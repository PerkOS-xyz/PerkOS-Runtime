import { useEffect, useId, useState } from 'react'
import { LINK_ACTIONS, type LinkInvitation, type LinkPermissionDraft, type LinkRequest } from '../../../shared/contract'
import { LinkActions, Selection, permissionSummary } from './LinkPermissionRow'
import { LinkRequestCard } from './LinkRequestCard'
import { usePairingQr } from './usePairingQr'

const reason = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure)
type Choice = { id: string; name: string }

export function InviteComputer({ standalone = false }: { standalone?: boolean }) {
  const [open, setOpen] = useState(standalone)
  const [invitation, setInvitation] = useState<LinkInvitation>()
  const [requests, setRequests] = useState<LinkRequest[]>([])
  const [message, setMessage] = useState<string>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let active = true
    let revision = 0
    const remote = window.perkos.remote
    const refresh = (): void => {
      const read = ++revision
      void Promise.all([remote.linkRequests?.() ?? [], remote.currentInvitation?.()]).then(([pending, current]) => {
        if (!active || read !== revision) return
        setRequests(pending)
        setInvitation(current)
      }, failure => { if (active && read === revision) setError(reason(failure)) })
    }
    const off = window.perkos.onEvent(event => {
      if (event.type === 'link/requests' || event.type === 'remote') refresh()
    })
    refresh()
    return () => { active = false; off() }
  }, [])

  return <div className={standalone ? 'computer-link-panel' : undefined}>
    {message !== undefined && <p className="notice" role="status">{message}</p>}
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    {requests.map(request => <LinkRequestCard key={request.id} request={request} onDecision={setMessage} />)}
    {invitation !== undefined && !requests.some(request => request.invitationId === invitation.id) &&
      <InvitationDetails key={invitation.id} invitation={invitation} onClose={message => {
        setInvitation(current => current?.id === invitation.id ? undefined : current)
        setMessage(message)
      }} />}
    {invitation === undefined && requests.length === 0 && <>
      {!standalone && <button type="button" className="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>Invite a computer</button>}
      {open && <InvitationPermission onInvite={value => { setMessage(undefined); setInvitation(value) }} />}
    </>}
  </div>
}

function InvitationPermission({ onInvite }: { onInvite(invitation: LinkInvitation): void }) {
  const title = useId()
  const [recipient, setRecipient] = useState<'own' | 'guest'>()
  const guest = recipient === 'guest'
  const [draft, setDraft] = useState<LinkPermissionDraft>({ agents: [], projects: [], may: [] })
  const [choices, setChoices] = useState<{ agents: Choice[]; projects: Choice[] }>()
  const [date, setDate] = useState('')
  const [limit, setLimit] = useState('')
  const [error, setError] = useState<string>()
  const [choiceError, setChoiceError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!guest || choices !== undefined) return
    let active = true
    setChoiceError(undefined)
    void Promise.all([window.perkos.bots.list(), window.perkos.projects.list()]).then(([agents, projects]) => {
      if (active) setChoices({ agents, projects })
    }, failure => { if (active) setChoiceError(reason(failure)) })
    return () => { active = false }
  }, [guest, choices])

  const project = draft.projects[0] ?? ''
  const until = date === '' ? undefined : new Date(date).getTime()
  const taskLimit = limit === '' ? undefined : Number(limit)
  const permission: LinkPermissionDraft = guest ? { ...draft, until, taskLimit }
    : { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] }
  const ready = recipient === 'own' || (guest && choices !== undefined && project !== '' && draft.agents.length > 0 && draft.may.length > 0
    && (until !== undefined || taskLimit !== undefined)
    && (until === undefined || until > Date.now())
    && (taskLimit === undefined || (Number.isSafeInteger(taskLimit) && taskLimit > 0)))

  return <form className="link-permission-form" aria-labelledby={title} onSubmit={async event => {
    event.preventDefault()
    if (!ready || busy) return
    setError(undefined)
    setBusy(true)
    try {
      const remote = window.perkos.remote
      let status = await remote.status()
      if (status.reach === 'local') throw new Error('Set “Who can reach it” to “This computer and your network” in Settings, Devices.')
      if (!status.enabled) status = await remote.enable()
      if (!status.enabled) throw new Error(status.problem ?? 'This computer could not open network access.')
      const address = status.urls[0]
      if (address === undefined) throw new Error('Connect this computer to Wi-Fi, Ethernet or Tailscale to invite another computer.')
      onInvite(await remote.invite(new URL(address).origin, permission))
    } catch (failure) {
      setError(reason(failure))
    } finally {
      setBusy(false)
    }
  }}>
    <h3 id={title}>1. Choose what the computer may do</h3>
    <fieldset disabled={busy}>
      <legend>Who are you inviting?</legend>
      <label><input type="radio" name={title} checked={recipient === 'own'} onChange={() => setRecipient('own')} /> One of my computers</label>
      <label><input type="radio" name={title} checked={guest} onChange={() => setRecipient('guest')} /> Someone else’s computer</label>
    </fieldset>
    {guest && <fieldset disabled={busy} className="invite-guest">
      <legend>Permission</legend>
      {choices === undefined ? <p role={choiceError === undefined ? 'status' : 'alert'}>{choiceError ?? 'Loading agents and projects…'}</p> : <>
        <Selection label="Agents it may see" choices={choices.agents} value={draft.agents} allowAll={false}
          onChange={agents => setDraft(before => ({ ...before, agents }))} />
        <label>Project <select value={project} onChange={event => {
          const id = event.target.value
          setDraft(before => ({ ...before, projects: id === '' ? [] : [id] }))
        }}>
          <option value="">Choose a project</option>
          {choices.projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <LinkActions value={draft.may} onChange={may => setDraft(before => ({ ...before, may }))} />
        <small>Talk to agents lets guests talk in task and project chats only.</small>
        <label>End date and time <input type="datetime-local" value={date} onChange={event => setDate(event.target.value)} /></label>
        <label>Completed task limit <input type="number" min="1" step="1" value={limit} onChange={event => setLimit(event.target.value)} /></label>
        <small>Set an end date, a completed task limit, or both. If you set both, access ends when either is reached.</small>
      </>}
    </fieldset>}
    {recipient !== undefined && <p aria-live="polite">{permissionSummary(permission, true)}.</p>}
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    <div className="link-permission-actions"><button type="submit" className="primary" disabled={!ready || busy}>{busy ? 'Creating invitation…' : 'Continue'}</button></div>
  </form>
}

function InvitationDetails({ invitation, onClose }: { invitation: LinkInvitation; onClose(message: string): void }) {
  const title = useId()
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState<string>()
  const qr = usePairingQr(invitation.text)
  const address = new URL(invitation.text).searchParams.get('address')
  const left = Math.max(0, Math.ceil((invitation.expiresAt - now) / 1000))
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (left === 0) onClose('The invitation expired.')
  }, [left, onClose])

  if (left === 0) return null
  return <section className="computer-invitation" aria-labelledby={title}>
    <h3 id={title}>2. Share the invitation</h3>
    <p>Give this only to the computer you are inviting. You will confirm it here before it gets access.</p>
    <div className="devices-code">
      {qr !== undefined && <img src={qr} alt="Computer invitation QR code" width={180} height={180} />}
      <div>
        <strong>{invitation.code.slice(0, 3)} {invitation.code.slice(3)}</strong>
        <span>Address <code>{address}</code></span>
        <span>Fingerprint <code>{invitation.fingerprint}</code></span>
        <small>{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} left</small>
      </div>
    </div>
    <p role="status">{feedback || 'Waiting for the computer to ask to join…'}</p>
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    <div className="link-permission-actions">
      <button type="button" className="primary" disabled={busy} onClick={() => {
        setError(undefined)
        void navigator.clipboard.writeText(invitation.text).then(() => setFeedback('Invitation copied.'), failure => setError(reason(failure)))
      }}>Copy invitation</button>
      <button type="button" className="ghost" disabled={busy} onClick={async () => {
        setError(undefined)
        setBusy(true)
        try {
          const cancelled = await window.perkos.remote.cancelInvitation(invitation.id)
          onClose(cancelled ? 'Invitation cancelled.' : 'The invitation is no longer open.')
        } catch (failure) {
          setError(reason(failure))
        } finally {
          setBusy(false)
        }
      }}>Cancel invitation</button>
    </div>
  </section>
}
