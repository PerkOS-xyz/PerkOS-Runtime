import { type KeyboardEvent, useEffect, useState } from 'react'
import { ArrowUp } from 'lucide-react'
import type { BuiltinView, Profile } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { COMPUTER_NAME_MOST, cleanComputerName } from '../../../shared/computer-name'
import { NO_NAME } from '../../../shared/sparky-knows'
import { AgentOrb } from '../avatars/AgentOrb'
import { facts } from '../settings/BuiltinModels'
import { FirstRunProgress } from './FirstRunProgress'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))
/** Enter held down on Back or Skip must not answer the question that opens under it. */
const heldEnter = (event: KeyboardEvent<HTMLInputElement>): void => { if (event.key === 'Enter' && event.repeat) event.preventDefault() }

/**
 * The first things asked the first time the app opens, by Sparky and where Home will find him: what to call the
 * person, then what to call this computer. One question at a time. The person's name starts as the system has it,
 * and the computer arrives with its name, to keep with one press or to change. Asked once; later both are changed
 * in Settings, under Account.
 *
 * Either question can be left as the system has it: "Skip" on the name keeps the one the app starts with, and the
 * computer keeps its name with one press. The second question leads back to the first.
 *
 * These are the app's own words in Sparky's voice, not answers of a model: he shows no thinking here.
 */
export function NamesStep({ profile, computer, start = 'you', onDone }: {
  profile: Profile
  /** The question to open on: the computer's, when the person comes back from the step after it. */
  start?: 'you' | 'computer'
  /** What the app read of this computer, shown under its name. Left out until it is read. */
  computer?: BuiltinView['computer']
  onDone: (profile: Profile) => void
}) {
  const [asking, setAsking] = useState<'you' | 'computer'>(start)
  const [name, setName] = useState(profile.name)
  /** The name as the app has it now: the one it started with, or the one saved here. The second question greets with it. */
  const [greeted, setGreeted] = useState(profile.name)
  // What this computer is called now, and what the person typed over it.
  const [called, setCalled] = useState<string | undefined>()
  const [computerName, setComputerName] = useState('')
  const [typed, setTyped] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    window.perkos.nodes.self().then(self => {
      if (!live) return
      setCalled(self.name)
      // What the person already typed is theirs.
      setComputerName(current => (current === '' ? self.name : current))
    }, () => { if (live) setCalled('') })
    return () => { live = false }
  }, [])

  /** The name is kept as soon as it is said, so closing the app here does not lose it. The question still counts as open. */
  const sayName = async (): Promise<void> => {
    setError(undefined)
    setBusy(true)
    try {
      const saved = await window.perkos.profile.update({ name })
      setGreeted(saved.name)
      setName(saved.name)
      setAsking('computer')
    } catch (failure) {
      setError(reason(failure))
    }
    setBusy(false)
  }

  /** Leave the name as the app has it: nothing is saved, what was typed is dropped, and the next question is asked. */
  const skipName = (): void => {
    setError(undefined)
    setName(greeted)
    setAsking('computer')
  }

  /** Back to the first question, with the name as it stands. */
  const backToName = (): void => {
    setError(undefined)
    setRenaming(false)
    setName(greeted)
    setAsking('you')
  }

  /** Go on with the computer as it is called, or as the person renamed it. Only then are both questions answered. */
  const sayComputer = async (rename: boolean): Promise<void> => {
    setError(undefined)
    setBusy(true)
    try {
      // The computer first: when its name is refused, nothing is marked as asked and the person can change it.
      if (rename && typed && cleanComputerName(computerName) !== called) {
        // What it is called from now on: if the next step fails and the person changes their mind, that is what changes.
        const renamed = await window.perkos.nodes.rename(computerName)
        setCalled(renamed.name)
        setComputerName(renamed.name)
      }
      onDone(await window.perkos.profile.update({ introduced: true }))
    } catch (failure) {
      setError(reason(failure))
    }
    setBusy(false)
  }

  const known = computer === undefined ? undefined : facts(computer)
  // Until the app says what this computer is called, or when it cannot: there is no name to keep, so he asks for one.
  const unknown = called === undefined || called === ''
  const field = renaming || unknown
  const sparky = (
    <span className="home-sparky-face">
      <AgentOrb name="Sparky" role="assistant" avatar={SPARKY_AVATAR} size={124} />
    </span>
  )

  return (
    <main className="stage home asks" data-alone="true">
      <FirstRunProgress step={asking === 'you' ? 1 : 2} />
      <section className="home-sparky" aria-label="Sparky asks">
        {asking === 'you'
          ? (
            <>
              <header className="home-sparky-head">
                {sparky}
                <div>
                  <h1>Hi, I&apos;m Sparky.</h1>
                  <span className="asks-more">I run your team on this computer.</span>
                  <p>What should I call you?</p>
                </div>
              </header>
              <form className="composer" onSubmit={event => { event.preventDefault(); if (!busy && name.trim() !== '') void sayName() }}>
                <div className="composer-box">
                  <input id="names-you" aria-label="Your name" value={name} maxLength={60} autoFocus autoComplete="off" placeholder="Your name" onKeyDown={heldEnter} onChange={event => setName(event.target.value)} />
                  <button type="submit" className="primary send-go" aria-label="Continue" title="Continue (Enter)" disabled={busy || name.trim() === ''}><ArrowUp size={18} aria-hidden="true" /></button>
                </div>
              </form>
              {error !== undefined && <p className="error-line" role="alert">{error}</p>}
              <p className="asks-hint">The app greets you with it. Change it any time in Settings, under Account.</p>
              <nav className="asks-nav" aria-label="Other ways on"><button type="button" className="link-button" disabled={busy} onClick={skipName}>Skip</button></nav>
            </>
          )
          : (
            <>
              <header className="home-sparky-head">
                {sparky}
                <div id="asks-computer">
                  <h1>{greeted === NO_NAME ? 'Good to meet you.' : `Good to meet you, ${greeted}.`}</h1>
                  {!unknown && <span className="asks-more">This computer is called <strong>{called}</strong>.</span>}
                  <p>{unknown ? 'What should I call this computer?' : renaming ? 'What should I call it?' : 'Keep that name?'}</p>
                </div>
              </header>
              {known !== undefined && <p className="asks-facts">{known.chip} · {known.memory} of memory</p>}
              {field
                ? (
                  <form className="composer" onSubmit={event => { event.preventDefault(); if (!busy) void sayComputer(true) }}>
                    <div className="composer-box">
                      <input id="names-computer" aria-label="This computer's name" value={computerName} maxLength={COMPUTER_NAME_MOST} autoFocus autoComplete="off" placeholder={called ?? ''} onKeyDown={heldEnter} onChange={event => { setComputerName(event.target.value); setTyped(true); setRenaming(true) }} />
                      <button type="submit" className="primary send-go" aria-label="Continue" title="Continue (Enter)" disabled={busy}><ArrowUp size={18} aria-hidden="true" /></button>
                    </div>
                    {/* Changed their mind, or the name was refused: the way on without renaming stays one press away. */}
                    <button type="button" className="link-button asks-keep" disabled={busy} onClick={() => void sayComputer(false)}>Keep it as it is</button>
                  </form>
                )
                : (
                  <div className="asks-actions">
                    {/* Enter held down on the name must not answer this question too. */}
                    <button type="button" className="pill" autoFocus aria-describedby="asks-computer" disabled={busy} onKeyDown={event => { if (event.repeat) event.preventDefault() }} onClick={() => void sayComputer(false)}>Keep it</button>
                    <button type="button" className="ghost" disabled={busy} onClick={() => { setError(undefined); setRenaming(true) }}>Rename</button>
                  </div>
                )}
              {error !== undefined && <p className="error-line" role="alert">{error}</p>}
              <p className="asks-hint">Linked computers and paired phones see this name. Change it any time in Settings, under Account.</p>
              <nav className="asks-nav" aria-label="Other ways on"><button type="button" className="link-button" disabled={busy} onClick={backToName}>Back</button></nav>
            </>
          )}
      </section>
    </main>
  )
}
