import { useEffect, useState } from 'react'
import type { Profile } from '../../../shared/contract'
import { COMPUTER_NAME_MOST, cleanComputerName } from '../../../shared/computer-name'
import sparkyHead from '../avatars/sparky-head.webp'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/**
 * The first thing asked the first time the app opens: what to call the person, and what to call this computer.
 * Both start as the system has them, so going on without typing keeps those. Asked once; later they are changed
 * in Settings, under Profile.
 */
export function NamesStep({ profile, onDone }: { profile: Profile; onDone: (profile: Profile) => void }) {
  const [name, setName] = useState(profile.name)
  // What this computer is called now, and what the person typed over it.
  const [called, setCalled] = useState<string | undefined>()
  const [computer, setComputer] = useState('')
  const [typed, setTyped] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    window.perkos.nodes.self().then(self => {
      if (!live) return
      setCalled(self.name)
      // What the person already typed is theirs.
      setComputer(current => (current === '' ? self.name : current))
    }, () => { if (live) setCalled('') })
    return () => { live = false }
  }, [])

  const go = async (): Promise<void> => {
    setError(undefined)
    setBusy(true)
    try {
      // The computer first: when its name is refused, nothing is marked as asked and the person can change it.
      if (typed && cleanComputerName(computer) !== called) {
        // What it is called from now on: if the next step fails and the person changes their mind, that is what changes.
        const renamed = await window.perkos.nodes.rename(computer)
        setCalled(renamed.name)
        setComputer(renamed.name)
      }
      onDone(await window.perkos.profile.update({ name, introduced: true }))
    } catch (failure) {
      setError(reason(failure))
      setBusy(false)
    }
  }

  return (
    <main className="wizard">
      <form className="wz-card names-step" onSubmit={event => { event.preventDefault(); void go() }}>
        <img className="wz-sparky" src={sparkyHead} alt="" width={84} height={84} />
        <span className="hero-kicker">Welcome</span>
        <h2>What should we call you?</h2>
        <p className="lead">Your name is how the app greets you, and this computer&apos;s name tells your computers apart when you link more than one. You can change both later in Settings, under Profile.</p>
        <div className="names-fields">
          <div className="field">
            <label htmlFor="names-you">Your name</label>
            <input id="names-you" value={name} maxLength={60} autoFocus autoComplete="off" onChange={event => setName(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="names-computer">This computer</label>
            <input id="names-computer" value={computer} maxLength={COMPUTER_NAME_MOST} autoComplete="off" placeholder={called ?? ''} onChange={event => { setComputer(event.target.value); setTyped(true) }} />
            <span className="field-hint">Linked computers and paired phones see this name.</span>
          </div>
        </div>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="wz-actions">
          <button type="submit" className="pill" disabled={busy || name.trim() === ''}>Continue <span aria-hidden="true">→</span></button>
        </div>
      </form>
    </main>
  )
}
