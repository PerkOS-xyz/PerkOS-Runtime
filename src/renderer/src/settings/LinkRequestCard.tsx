import { useId, useState } from 'react'
import type { LinkRequest } from '../../../shared/contract'
import { permissionSummary } from './LinkPermissionRow'

export function LinkRequestCard({ request, onDecision }: { request: LinkRequest; onDecision: (message: string) => void }) {
  const id = useId()
  const [check, setCheck] = useState('')
  const [busy, setBusy] = useState(false)
  // Another of the person's computers asks: there is no joining computer showing a check number.
  const by = request.introducedBy
  const ready = by !== undefined || check.length === 6
  const decide = async (approve: boolean): Promise<void> => {
    if (busy || (approve && !ready)) return
    setBusy(true)
    try {
      if (approve) {
        const approved = await window.perkos.remote.approveLink(request.id, by === undefined ? check : '')
        onDecision(!approved ? 'This request could no longer be approved.'
          : by === undefined ? `Linked to ${request.name}.` : `Approved. ${by.name} links this computer with ${request.name} next.`)
      } else {
        const denied = await window.perkos.remote.denyLink(request.id)
        onDecision(denied ? 'The link request was denied.' : 'This request is no longer waiting.')
      }
    } catch (failure) {
      onDecision(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  if (by !== undefined) return <form className="devices-switch link-request" aria-labelledby={id} onSubmit={event => { event.preventDefault(); void decide(true) }}>
    <b id={id}>{by.name} asks to link this computer with {request.name}</b>
    <dl>
      <dt>Asked by (one of your linked computers)</dt><dd>{by.name}</dd>
      <dt>Computer to link (said by {by.name})</dt><dd>{request.name}</dd>
      <dt>Fingerprint (said by {by.name})</dt><dd><code>{request.fingerprint}</code></dd>
      {request.address !== '' && <><dt>Address this computer would dial</dt><dd><code>{request.address}</code> · {request.network}</dd></>}
      <dt>Asked at (this computer’s clock)</dt><dd>{new Date(request.requestedAt).toLocaleString()}</dd>
      <dt>Permission (one of your computers)</dt><dd>{permissionSummary(request.permission, true)}</dd>
    </dl>
    <p className="muted">Check the fingerprint on {request.name}. Once you approve, these two computers link by themselves, now and after either restarts.</p>
    <footer>
      <button type="submit" className="primary" disabled={busy}>Approve</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => void decide(false)}>Deny</button>
    </footer>
  </form>
  return <form className="devices-switch link-request" aria-labelledby={id} onSubmit={event => { event.preventDefault(); void decide(true) }}>
    <b id={id}>A computer asks to join</b>
    <dl>
      <dt>Name (said by that computer)</dt><dd>{request.name}</dd>
      <dt>System (said by that computer)</dt><dd>{request.system || 'Unspecified'}</dd>
      <dt>App version (said by that computer)</dt><dd>{request.version || 'Unspecified'}</dd>
      <dt>Connection address (seen by this computer)</dt><dd><code>{request.address || 'Unknown'}</code> · {request.network}</dd>
      <dt>Asked at (this computer’s clock)</dt><dd>{new Date(request.requestedAt).toLocaleString()}</dd>
      <dt>Fingerprint (from the key exchange)</dt><dd><code>{request.fingerprint}</code></dd>
      <dt>Permission (from the {request.permissionSource})</dt><dd>{permissionSummary(request.permission, true)}</dd>
    </dl>
    <div className="field">
      <label htmlFor={`${id}-check`}>6-digit check number from the joining computer</label>
      <input id={`${id}-check`} inputMode="numeric" autoComplete="off" value={check}
        onChange={event => setCheck(event.target.value.replace(/\D/g, '').slice(0, 6))} />
    </div>
    <footer>
      <button type="submit" className="primary" disabled={busy || !ready}>Approve</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => void decide(false)}>Deny</button>
    </footer>
  </form>
}
