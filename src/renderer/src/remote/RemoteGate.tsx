import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import logoName from '../assets/logo-name.png'
import { ConnectError, connect, forgetToken, type LinkState, pair, savedToken } from './client'

/** What another device calls itself until the person renames it. */
function guessName(): string {
  const agent = navigator.userAgent
  if (/iPhone/.test(agent)) return 'iPhone'
  if (/iPad/.test(agent)) return 'iPad'
  if (/Android/.test(agent)) return 'Android phone'
  if (/Macintosh/.test(agent)) return 'Mac browser'
  if (/Windows/.test(agent)) return 'Windows browser'
  return 'Browser'
}

type Phase = 'connecting' | 'pair' | 'ready' | 'unreachable'

/**
 * Another device's way in: connect to the computer that serves this page,
 * pairing first with its one-time code, then show the app.
 */
export function RemoteGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('connecting')
  const [code, setCode] = useState(() => new URLSearchParams(location.search).get('pair') ?? '')
  const [name, setName] = useState(guessName)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<LinkState>('open')
  const [looksOnly, setLooksOnly] = useState(false)

  // What this device may do is set on the computer, and can change while the page is open: the computer then
  // drops the connection, and the page asks again when it is back.
  const askScope = (): void => {
    void window.perkos.remote.me().then(me => setLooksOnly(me?.scope === 'view'), () => undefined)
  }

  const open = async (token: string): Promise<void> => {
    try {
      const api = await connect(token, state => {
        setLink(state)
        if (state === 'open' && typeof window.perkos === 'object') askScope()
      }, () => {
        forgetToken()
        location.reload()
      })
      window.perkos = api
      askScope()
      setPhase('ready')
    } catch (failure) {
      if (failure instanceof ConnectError && failure.reason === 'unpaired') {
        forgetToken()
        setPhase('pair')
      } else {
        setPhase('unreachable')
      }
    }
  }

  useEffect(() => {
    const token = savedToken()
    if (token === undefined) setPhase('pair')
    else void open(token)
  }, [])

  // The computer could not be reached at first: try again now and then.
  useEffect(() => {
    if (phase !== 'unreachable') return
    const timer = setInterval(() => {
      void fetch('/auth?token=' + encodeURIComponent(savedToken() ?? ''), { cache: 'no-store' }).then(response => {
        if (response.status === 204) location.reload()
        if (response.status === 401) {
          forgetToken()
          location.reload()
        }
      }).catch(() => undefined)
    }, 3000)
    return () => clearInterval(timer)
  }, [phase])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    setError(undefined)
    setBusy(true)
    pair(code.replace(/\D/g, ''), name).then(async token => {
      history.replaceState(null, '', location.pathname)
      await open(token)
    }, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false))
  }

  if (phase === 'ready') {
    return (
      <>
        {children}
        {link === 'reconnecting' && <div className="link-banner" role="status"><span className="gate-dot" aria-hidden="true" />Reconnecting to your computer… Your place is kept.</div>}
        {link === 'open' && looksOnly && <div className="link-banner looks-only" role="status" title="To act from this device, change what it may do on your computer, in Settings, under Devices.">This device can only look</div>}
      </>
    )
  }
  return (
    <main className="gate">
      <img className="gate-logo" src={logoName} alt="PerkOS" />
      {phase === 'pair'
        ? (
          <form className="gate-card" onSubmit={submit}>
            <h1>Pair this device</h1>
            <p>On your computer, open PerkOS Runtime, then Settings, under Devices, and choose Pair a device. Type the code it shows.</p>
            <label className="gate-code">
              <span>Code</span>
              <input inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="000000" value={code} onChange={event => setCode(event.target.value)} autoFocus />
            </label>
            <label>
              <span>This device</span>
              <input value={name} maxLength={60} onChange={event => setName(event.target.value)} />
            </label>
            {error !== undefined && <div className="notice error" role="alert">{error}</div>}
            <button type="submit" className="primary" disabled={busy || code.replace(/\D/g, '').length !== 6}>{busy ? 'Pairing…' : 'Pair'}</button>
          </form>
        )
        : (
          <div className="gate-card gate-wait" role="status">
            <span className="gate-dot" aria-hidden="true" />
            {phase === 'connecting' ? 'Connecting to your computer…' : 'Cannot reach your computer. Check that it is on, with Devices turned on in Settings, and on the same network.'}
          </div>
        )}
    </main>
  )
}
