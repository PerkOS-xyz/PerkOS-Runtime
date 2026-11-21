import { NodeFingerprint } from '../nodes/NodeFingerprint'
import { encryptionLine } from '../nodes/nodeLine'
import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { readTheme, hexColor, useThemeRevision } from '../theme'
import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import type { CoreEvent, DeviceScope, LinkRequest, RemoteStatus } from '../../../shared/contract'
import { ConnectAgent } from './ConnectAgent'
import { LinkRequestCard } from './LinkRequestCard'
import { LinkPermissionRow } from './LinkPermissionRow'

function ago(at: number | undefined): string {
  if (at === undefined) return 'never connected'
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString()
}

/** What a paired phone or browser may do, as the person chooses it. */
const SCOPES: ReadonlyArray<[DeviceScope, string]> = [['act', 'Look and act'], ['view', 'Only look'], ['coordinate', 'Coordinate (no approvals)']]

/**
 * Settings, Devices: let the person's phone or another computer reach the
 * agents on this one, pair it with a one-time code, and unpair it.
 */
export function DevicesSection() {
  const [requests, setRequests] = useState<LinkRequest[]>([])
  const [decision, setDecision] = useState<string>()
  const [status, setStatus] = useState<RemoteStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [invitation, setInvitation] = useState<{ code: string; expiresAt: number }>()
  const [qr, setQr] = useState<string | undefined>()
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    window.perkos.remote.status().then(setStatus, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
    let active = true
    let revision = 0
    const refresh = (): void => {
      const read = ++revision
      void window.perkos.remote.linkRequests?.().then(value => {
        if (active && read === revision) setRequests(value)
      }, failure => { if (active && read === revision) setError(String(failure)) })
    }
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'remote') setStatus(event.remote)
      if (event.type === 'link/requests') refresh()
    })
    refresh()
    return () => { active = false; off() }
  }, [])

  const themeRevision = useThemeRevision()
  const pairing = status?.pairing !== undefined && status.pairing.expiresAt > now ? status.pairing : undefined
  const link = pairing === undefined || status?.urls[0] === undefined ? undefined : `${status.urls[0]}/?pair=${pairing.code}`
  useEffect(() => {
    if (link === undefined) {
      setQr(undefined)
      return
    }
    const color = readTheme()
    let current = true
    void QRCode.toDataURL(link, { margin: 1, width: 360, color: { dark: hexColor(color('--qr-dark')), light: hexColor(color('--qr-light')) } }).then(url => { if (current) setQr(url) })
    return () => { current = false }
  }, [link, themeRevision])
  useEffect(() => {
    if (status?.pairing === undefined && invitation === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [status?.pairing, invitation])

  const run = (action: () => Promise<RemoteStatus>): void => {
    setError(undefined)
    action().then(setStatus, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  if (status === undefined) {
    return (
      <section className="settings-section">
        <div className="conn-section-head"><h3>Your devices</h3><p>{error ?? 'Loading…'}</p></div>
      </section>
    )
  }
  const left = pairing === undefined ? 0 : Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000))
  return (
    <section className="settings-section devices" aria-labelledby="devices-title">
      <div className="conn-section-head">
        <h3 id="devices-title">Your devices</h3>
        <p>Open your agents from your phone or another computer on this network, or on your Tailscale network. Your agents, chats and keys stay on this computer; the other device shows them.</p>
      </div>

      {decision !== undefined && <p className="notice" role="status">{decision}</p>}
      {requests.map(request => <LinkRequestCard key={request.id} request={request} onDecision={setDecision} />)}
      <NodeFingerprint value={status.fingerprint} local />
      <div className="devices-switch">
        <div>
          <b>{status.enabled ? (status.reach === 'local' ? 'Programs on this computer can reach the board' : 'Other devices can reach this computer') : 'Remote access is off'}</b>
          <span>{status.enabled ? `Listening on port ${status.port}.` : 'Turn it on to pair your phone.'}</span>
        </div>
        <button type="button" className={status.enabled ? 'ghost' : 'primary'} onClick={() => run(status.enabled ? window.perkos.remote.disable : window.perkos.remote.enable)}>
          {status.enabled ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      <SettingRow label="Who can reach it" help="Choose where remote access listens.">
        <SettingSelect label="Who can reach it" value={status.reach ?? 'network'}
          onChange={value => run(() => window.perkos.remote.setReach(value === 'local' ? 'local' : 'network'))}
          options={[{ value: 'local', label: 'Only this computer' }, { value: 'network', label: 'This computer and your network' }]} />
      </SettingRow>
      {status.problem !== undefined && <div className="notice error" role="alert">{status.problem}</div>}
      {error !== undefined && <div className="notice error" role="alert">{error}</div>}

      {status.enabled && (
        <>
          <div className="devices-urls">
            <span>{status.reach === 'local' ? 'Open on this computer' : 'Open on the other device'}</span>
            {status.urls.length === 0 ? <code>No network found. Connect this computer to Wi-Fi or Tailscale.</code> : status.urls.map(url => <code key={url}>{url}</code>)}
          </div>
          {pairing === undefined
            ? <button type="button" className="primary devices-pair" onClick={() => run(window.perkos.remote.pair)} disabled={status.urls.length === 0}>Pair a device</button>
            : (
              <div className="devices-code">
                {qr !== undefined && <img src={qr} alt="Scan to open PerkOS Runtime with this code" width={180} height={180} />}
                <div>
                  <span>{status.reach === 'local' ? 'Use this code to pair a program on this computer' : 'Scan it with your phone, or open the address and type this code'}</span>
                  <strong>{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</strong>
                  <small>Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} more.</small>
                </div>
              </div>
            )}
          <button type="button" className="ghost" disabled={status.urls.length === 0} onClick={() => {
            setError(undefined)
            void window.perkos.remote.invite(status.urls[0]!).then(setInvitation, (failure: unknown) => setError(String(failure)))
          }}>Invite a computer</button>
          {invitation !== undefined && invitation.expiresAt > now && <p>Computer invitation code <strong>{invitation.code}</strong></p>}
          <p className="devices-warning">New devices can talk to your agents and approve their work. Choose Coordinate (no approvals) for a coordinator program, or Only look for a device that should just watch.</p>
        </>
      )}

      {window.runtimeAgentConnection && <ConnectAgent connection={window.runtimeAgentConnection} enabled={status.enabled} />}

      {status.devices.length > 0 && (
        <ul className="devices-list" aria-label="Paired devices">
          {status.devices.map(device => (
            <li key={device.id}>
              <span className="devices-dot" data-online={device.online} aria-label={device.online ? 'Connected' : 'Not connected'} />
              <div>
                <b>{device.name}</b>
                <span>{device.online ? 'Connected now' : `Last seen ${ago(device.lastSeenAt)}`} · paired {new Date(device.pairedAt).toLocaleDateString()}</span>
                {device.fingerprint !== undefined && <span>Linked fingerprint <code>{device.fingerprint}</code></span>}
                {device.computer && <span>{encryptionLine(device)}</span>}
                {device.problem !== undefined && <span role="alert">{device.problem}</span>}
                {device.permission !== undefined && <LinkPermissionRow device={device} permission={device.permission} setStatus={setStatus} />}
              </div>
              {device.scope !== undefined && (
                <div className="segmented devices-scope" role="radiogroup" aria-label={`What ${device.name} may do`}>
                  {SCOPES.filter(([scope]) => !device.mcp || scope !== 'act').map(([scope, label]) => (
                    <button key={scope} type="button" role="radio" aria-checked={device.scope === scope} onClick={() => device.scope !== scope && run(async () => window.perkos.remote.setScope(device.id, scope))}>{label}</button>
                  ))}
                </div>
              )}
              {device.scope === 'coordinate' && (
                <div className="devices-agents" title="It can add agents and change their name, role, runtime, model, daily limit and instructions, here and on linked computers. It never removes agents or changes what they can reach.">
                  <span>May create and edit agents</span>
                  <SettingSwitch label="May create and edit agents" checked={device.manageAgents === true}
                    onChange={on => run(() => window.perkos.remote.setManageAgents(device.id, on))} />
                </div>
              )}
              <button type="button" className="ghost" onClick={() => run(async () => window.perkos.remote.revoke(device.id))}>Unpair</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
