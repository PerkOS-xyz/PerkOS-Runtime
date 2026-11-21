import { useId, useState } from 'react'
import type { LinkRequest } from '../../../shared/contract'
import { permissionSummary } from './LinkPermissionRow'

export function LinkRequestCard({ request, onDecision }: { request: LinkRequest; onDecision: (message: string) => void }) {
  const id = useId()
  const [check, setCheck] = useState('')
  const [busy, setBusy] = useState(false)
  const decide = async (approve: boolean): Promise<void> => {
    if (busy || (approve && check.length !== 6)) return
    setBusy(true)
    try {
      if (approve) {
        const approved = await window.perkos.remote.approveLink(request.id, check)
        onDecision(approved ? `Linked to ${request.name}.` : 'This request could no longer be approved.')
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
      <button type="submit" className="primary" disabled={busy || check.length !== 6}>Approve</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => void decide(false)}>Deny</button>
    </footer>
  </form>
}
