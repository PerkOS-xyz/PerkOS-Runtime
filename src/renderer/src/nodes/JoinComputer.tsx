import { useEffect, useState } from 'react'
import type { AccountComputer, LinkWaiting } from '../../../shared/contract'

const reason = (value: unknown): string => value instanceof Error ? value.message : String(value)
const APPROVAL_POLL_MS = 1_500

export function JoinComputer({ busy, setBusy, onLinked }: {
  busy: boolean; setBusy: (busy: boolean) => void; onLinked: (name: string) => void
}) {
  const [invitation, setInvitation] = useState('')
  const [accountId, setAccountId] = useState('')
  const [computers, setComputers] = useState<AccountComputer[]>([])
  const [accountError, setAccountError] = useState<string>()
  useEffect(() => {
    let active = true
    let revision = 0
    const refresh = (): void => {
      const read = ++revision
      setComputers([])
      setAccountId('')
      setAccountError(undefined)
      void window.perkos.account?.status().then(async status => {
        const list = status.account === undefined ? [] : await window.perkos.account.computers()
        if (active && read === revision) setComputers(list.filter(computer => !computer.current))
      }).catch(failure => { if (active && read === revision) setAccountError(reason(failure)) })
    }
    refresh()
    const off = window.perkos.onEvent(event => { if (event.type === 'account') refresh() })
    return () => { active = false; off() }
  }, [])
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [waiting, setWaiting] = useState<LinkWaiting>()
  const [cancelling, setCancelling] = useState(false)
  useEffect(() => {
    if (waiting === undefined) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = (): void => {
      void window.perkos.nodes.finishLink(waiting.id).then(node => {
        if (!active) return
        if (node === undefined) {
          timer = setTimeout(poll, APPROVAL_POLL_MS)
          return
        }
        setWaiting(undefined)
        setBusy(false)
        setAddress('')
        setCode('')
        setInvitation('')
        setAccountId('')
        onLinked(waiting.name)
      }, (failure: unknown) => {
        if (!active) return
        setWaiting(undefined)
        setBusy(false)
        setError(reason(failure))
      })
    }
    timer = setTimeout(poll, APPROVAL_POLL_MS)
    return () => { active = false; clearTimeout(timer) }
  }, [waiting, onLinked, setBusy])
  const enteredCode = code.replace(/\D/g, '')
  const pasted = invitation.trim()
  const ready = pasted !== '' || (address.trim() !== '' && (accountId !== '' || enteredCode.length === 6))
  const submit = (): void => {
    if (busy || !ready) return
    if (pasted !== '' && !pasted.startsWith('perkos-link://')) {
      setError('Paste the whole invitation from Copy invitation.')
      return
    }
    setBusy(true)
    setError(undefined)
    const join = pasted !== '' ? window.perkos.nodes.link(pasted, '')
      : accountId !== '' ? window.perkos.nodes.link(address, '', accountId)
        : window.perkos.nodes.link(address, enteredCode)
    void join.then(setWaiting, (failure: unknown) => {
      setError(reason(failure))
      setBusy(false)
    })
  }
  return (
    <section className="computer-link" aria-labelledby="link-title">
      <div className="computer-link-text">
        <h2 id="link-title">Join a computer</h2>
        <p>Paste the invitation you received, or enter its address and six-digit code. The inviting computer will confirm your request.</p>
        <p className="computer-link-account">Signed in to the same account on both? Your other computers appear here to join, and you still confirm each one.</p>
        {accountError !== undefined && <p role="status">{accountError}</p>}
      </div>
      <form className="computer-link-form" onSubmit={event => { event.preventDefault(); submit() }}>
        {waiting === undefined && <>
          {computers.length > 0 && <div className="field">
            <label htmlFor="link-account">Computers on your account</label>
            <select id="link-account" value={accountId} disabled={busy} onChange={event => {
              setAccountId(event.target.value)
              setInvitation('')
            }}>
              <option value="">Use an invitation</option>
              {computers.map(computer => <option key={computer.id} value={computer.id}>{computer.name}</option>)}
            </select>
          </div>}
          {accountId === '' && <div className="field">
            <label htmlFor="link-invitation">Paste an invitation</label>
            <input id="link-invitation" value={invitation} disabled={busy} autoComplete="off" spellCheck={false} onChange={event => setInvitation(event.target.value)} />
          </div>}
          {(pasted === '' || accountId !== '') && <div className="field">
            <label htmlFor="link-address">{accountId === '' ? 'Address' : 'Address of the selected computer'}</label>
            <input id="link-address" value={address} disabled={busy} placeholder="http://100.64.0.2:3170" autoComplete="off" spellCheck={false} onChange={event => setAddress(event.target.value)} />
          </div>}
          {accountId === '' && pasted === '' && <div className="field">
            <label htmlFor="link-code">Six-digit code</label>
            <input id="link-code" value={code} disabled={busy} placeholder="123 456" inputMode="numeric" autoComplete="one-time-code" maxLength={7} onChange={event => setCode(event.target.value)} />
          </div>}
        </>}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {waiting !== undefined && <div className="link-waiting">
          <p role="status">Waiting for approval on {waiting.name}. Give it this number: <strong>{waiting.check.slice(0, 3)} {waiting.check.slice(3)}</strong></p>
          <p>Inviting computer’s fingerprint <code>{waiting.fingerprint}</code></p>
          <button type="button" className="ghost" disabled={cancelling} onClick={async () => {
            setCancelling(true)
            try {
              if (await window.perkos.nodes.cancelLink(waiting.id)) {
                setWaiting(undefined)
                setBusy(false)
                setError(undefined)
              }
            } catch (failure) {
              setError(reason(failure))
            } finally {
              setCancelling(false)
            }
          }}>Cancel</button>
        </div>}
        <button type="submit" className="primary" disabled={busy || !ready}>{busy ? 'Joining…' : 'Join'}</button>
      </form>
    </section>
  )
}
