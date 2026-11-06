import { useState } from 'react'
import { Check, CircleAlert, ExternalLink, KeyRound, LockOpen, Plug } from 'lucide-react'
import type { ConnectionView } from '../../shared/contract'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** The Connections screen: every provider an agent can run on, grouped. Free providers today. */
export function ConnectionsView({ connections }: { connections: ConnectionView[] }) {
  const free = connections.filter(item => item.section === 'free')
  const on = connections.filter(item => item.state === 'on').length
  return (
    <main className="stage connections">
      <header className="stage-head">
        <span className="head-tile"><Plug aria-hidden="true" /></span>
        <div>
          <h1>Connections</h1>
          <div className="source">{on === 0 ? 'Nothing connected yet' : `${on} connected`} · keys stay on this computer, encrypted by your system keychain</div>
        </div>
      </header>
      <div className="connections-body">
        <div className="conn-hero">
          <div className="conn-kicker">Your tools, all at the same table</div>
          <h2>Connect your agents.</h2>
          <p>Bring the intelligence you already use. Keep control of where it runs.</p>
        </div>
        <section aria-labelledby="free-title">
          <div className="conn-section-head">
            <h3 id="free-title">Free to start</h3>
            <p>Online models that cost nothing. Answers come from the provider, not this computer.</p>
          </div>
          <div className="conn-grid">
            {free.map((item, index) => <ProviderCard key={item.providerId} item={item} index={index} />)}
          </div>
        </section>
      </div>
    </main>
  )
}

const STATE_LABEL: Record<ConnectionView['state'], string> = { on: 'Connected', off: 'Not connected', error: 'Needs attention' }

function ProviderCard({ item, index }: { item: ConnectionView; index: number }) {
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState('')
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const titleId = `conn-${item.providerId}`
  const host = item.keyUrl === undefined ? undefined : new URL(item.keyUrl).host

  const connect = (): void => {
    setError(undefined)
    setChecking(true)
    window.perkos.connections.connect(item.providerId, item.method === 'key' ? key : undefined).then(
      () => {
        setOpen(false)
        setKey('')
      },
      (failure: unknown) => setError(reason(failure)),
    ).finally(() => setChecking(false))
  }
  const start = (): void => {
    if (item.method === 'none') connect()
    else setOpen(true)
  }

  return (
    <article className="conn-card" data-state={item.state} aria-labelledby={titleId} style={{ animationDelay: `${index * 45}ms` }}>
      <div className="conn-top">
        <span className="conn-tile">{item.method === 'none' ? <LockOpen aria-hidden="true" /> : <KeyRound aria-hidden="true" />}</span>
        <span className="conn-state" data-state={item.state}><i />{STATE_LABEL[item.state]}</span>
      </div>
      <h4 id={titleId}>{item.label}</h4>
      <div className="conn-eyebrow">{item.method === 'none' ? 'No key needed' : 'Free key'}</div>
      <p className="conn-summary">{item.summary}</p>
      {item.caveat !== undefined && <p className="conn-caveat">{item.caveat}</p>}
      {item.state === 'on' && <div className="conn-meta"><Check aria-hidden="true" />{item.models.length} {item.models.length === 1 ? 'model' : 'models'} ready for your agents</div>}
      {item.state === 'error' && item.detail !== undefined && <p className="conn-detail"><CircleAlert aria-hidden="true" />{item.detail}</p>}

      {open && (
        <form className="conn-form" onSubmit={event => { event.preventDefault(); connect() }} onKeyDown={event => { if (event.key === 'Escape') setOpen(false) }}>
          <ol>
            <li>
              <button type="button" className="conn-link" onClick={() => { if (item.keyUrl !== undefined) void window.perkos.openExternal(item.keyUrl) }}>
                Get a free key at {host}<ExternalLink aria-hidden="true" />
              </button>
            </li>
            <li>
              <input
                type="password"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                aria-label={`${item.label} key`}
                placeholder={item.keyPlaceholder === undefined ? 'Paste the key here' : `Paste the key here (${item.keyPlaceholder})`}
                value={key}
                onChange={event => setKey(event.target.value)}
              />
            </li>
          </ol>
          {error !== undefined && <p className="error-line" role="alert">{error}</p>}
          <div className="conn-actions">
            <button type="button" className="ghost" onClick={() => { setOpen(false); setError(undefined) }}>Cancel</button>
            <button type="submit" className="primary" disabled={checking || key.trim() === ''}>{checking ? 'Checking…' : 'Connect'}</button>
          </div>
        </form>
      )}

      {!open && (
        <>
          {error !== undefined && <p className="error-line" role="alert">{error}</p>}
          <div className="conn-actions">
            {item.state === 'off' && <button type="button" className="primary" disabled={checking} onClick={start}>{checking ? 'Connecting…' : 'Connect'}</button>}
            {item.state === 'error' && <button type="button" className="primary" disabled={checking} onClick={start}>{checking ? 'Connecting…' : 'Connect again'}</button>}
            {item.state !== 'off' && <button type="button" className="ghost" onClick={() => void window.perkos.connections.disconnect(item.providerId)}>Disconnect</button>}
          </div>
        </>
      )}
    </article>
  )
}
