import { useEffect, useRef, useState } from 'react'
import type { Bot, ConnectionView, RuntimeStatus } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { isLocal, type ModelAdvice, modelAdvice, runtimeForSparky } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'
import { useOnDevice } from '../remote/device'
import { FirstRunProgress } from './FirstRunProgress'

/** The free provider that connects in one press: it needs no account and no key. */
const KEYLESS = 'kilo'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/**
 * How long the screen waits to hear that a download was refused. The call that starts one ends when the download
 * does, minutes later: only a refusal comes back at once.
 */
const REFUSAL_MS = 600

/** A size as people read it: `2.7 GB`. */
const gb = (value: number): string => `${value.toFixed(1)} GB`

/** A sentence that ends: what the app says of a failure is not always closed with a full stop. */
const ended = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)

/** What can already answer, as Sparky says it. */
function readyLine(runtime: RuntimeStatus): string {
  if (runtime.id === 'free') return 'A free model online is connected, so I can think with it right now.'
  if (runtime.subscription === true) return `${runtime.label} is connected, so I can think with it right now.`
  return `${runtime.label} is ready on this computer, so I can think with it right now.`
}

/**
 * How Sparky will think, asked by Sparky where Home will find him: one recommendation from what the app found on
 * this computer, with every other way one press away. These are the app's own words in his voice, not answers of
 * a model.
 *
 * A model for this computer downloads while the person goes on: pressing its button opens the app, and Home says
 * how far the download is.
 */
export function ModelStep({ runtimes, connections, sparky, onDone, onBack, onOthers, onOpenConnections }: {
  runtimes: RuntimeStatus[]
  connections: ConnectionView[]
  sparky: Bot | undefined
  onDone: () => void
  /** Back to the question before this one. Given only in the first run, where this is the third question. */
  onBack?: () => void
  /** Show every way to think, as a list. */
  onOthers: () => void
  onOpenConnections: () => void
}) {
  const onDevice = useOnDevice()
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    const read = (): void => setOnline(navigator.onLine)
    window.addEventListener('online', read)
    window.addEventListener('offline', read)
    return () => { window.removeEventListener('online', read); window.removeEventListener('offline', read) }
  }, [])

  const advice: ModelAdvice = modelAdvice(runtimes, online, sparky)

  // The moment a model can answer and Sparky's cannot, Sparky takes the new one.
  const move = sparky === undefined || onDevice ? undefined : runtimeForSparky(sparky, runtimes)
  // A model on its way is his only when he thinks with one on this computer. Else it is offered, not taken.
  const mine = sparky === undefined || isLocal(sparky.runtime)
  useEffect(() => {
    if (sparky === undefined || move === undefined) return
    window.perkos.bots.update(sparky.id, { runtime: move, model: '' }).catch((failure: unknown) => setError(reason(failure)))
  }, [sparky, move])

  // The screen may be left while a download's start is still awaited: nothing is done to a screen that is gone.
  const here = useRef(true)
  useEffect(() => { here.current = true; return () => { here.current = false } }, [])
  const keyless = connections.find(item => item.providerId === KEYLESS)

  const run = (task: () => Promise<unknown>): void => {
    setError(undefined)
    setBusy(true)
    task().catch((failure: unknown) => setError(reason(failure))).finally(() => setBusy(false))
  }

  /**
   * Start the model's download and go on: it continues behind the app, and Home says how far it is. The model is
   * for Sparky, so he is set to think with it first when he was on something else.
   */
  const download = (action: string): void => {
    setError(undefined)
    setBusy(true)
    const going = Symbol('going')
    const first = sparky === undefined || isLocal(sparky.runtime) ? Promise.resolve() : window.perkos.bots.update(sparky.id, { runtime: 'builtin', model: '' })
    void first.then(() => {
      const over = window.perkos.runtimes.act('builtin', action).then(() => undefined, (failure: unknown) => ({ failure }))
      return Promise.race([over, new Promise<typeof going>(resolve => setTimeout(() => resolve(going), REFUSAL_MS))])
    }).then(outcome => {
      if (!here.current) return
      setBusy(false)
      // Still running after a moment: it started. A call that is over this soon was refused, or the download
      // ended at once, whole or failed: the screen stays and shows which.
      if (outcome === going) onDone()
      else if (outcome !== undefined) setError(reason(outcome.failure))
    }, (failure: unknown) => { if (here.current) { setBusy(false); setError(reason(failure)) } })
  }

  const sparkyFace = (
    <span className="home-sparky-face">
      <AgentOrb name="Sparky" role="assistant" avatar={SPARKY_AVATAR} size={124} />
    </span>
  )
  const others = <button type="button" className="ghost" disabled={busy} onClick={onOthers}>Show other ways</button>
  const freeWay = keyless === undefined ? null : (
    <li className="asks-way">
      <strong>Free online</strong>
      <p>Starts now, through {keyless.label}, with no account and no key.</p>
      <p className="asks-will"><b>Will:</b> answer in seconds.</p>
      {keyless.caveat !== undefined && <p className="asks-will"><b>To know:</b> {keyless.caveat}</p>}
      <button type="button" className="primary" disabled={busy} onClick={() => run(() => window.perkos.connections.connect(KEYLESS))}>Start online</button>
    </li>
  )

  // A paired phone or browser does not sit at the computer: how the computer thinks is chosen there.
  if (onDevice) {
    return (
      <main className="stage home asks" data-alone="true">
        <section className="home-sparky" aria-label="Sparky asks">
          <header className="home-sparky-head">
            {sparkyFace}
            <div><h1>This is chosen at the computer itself.</h1><span className="asks-more">The model I think with is set up there, not from a phone or a browser.</span></div>
          </header>
          <div className="asks-actions"><button type="button" className="pill" autoFocus onClick={onDone}>Back to the app</button></div>
        </section>
      </main>
    )
  }

  const skips = advice.kind !== 'ready' && advice.kind !== 'getting' && advice.kind !== 'waiting'
  return (
    <main className="stage home asks" data-alone="true">
      {onBack !== undefined && <FirstRunProgress step={3} />}
      <section className="home-sparky" aria-label="Sparky asks">
        {advice.kind === 'ready' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div id="asks-model">
                <h1>I looked at this computer.</h1>
                <span className="asks-more">{readyLine(advice.runtime)}</span>
                <p>Shall we begin?</p>
              </div>
            </header>
            <div className="asks-actions">
              <button type="button" className="pill" autoFocus aria-describedby="asks-model" onKeyDown={event => { if (event.repeat) event.preventDefault() }} onClick={onDone}>Continue</button>
              {others}
            </div>
          </>
        )}

        {advice.kind === 'waiting' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div id="asks-model">
                <h1>I am waiting for {advice.runtime.label}.</h1>
                {advice.runtime.detail !== '' && <span className="asks-more">{advice.runtime.detail}</span>}
                <p>You can wait, or choose another way.</p>
              </div>
            </header>
            <div className="asks-actions">
              <button type="button" className="pill" autoFocus aria-describedby="asks-model" onClick={onDone}>Continue</button>
              {others}
            </div>
          </>
        )}

        {advice.kind === 'getting' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div>
                <h1>{mine ? 'I am getting my model.' : 'A model is on its way to this computer.'}</h1>
                {/* The number is not read out at every step: the sentence is said once. */}
                <span className="asks-more" role="status">{advice.label}<span aria-hidden="true">{advice.percent === undefined ? '' : `: ${advice.percent}%`}</span>.{mine ? ' I will answer as soon as it is here.' : ''}</span>
                <p>{mine ? 'You can go on meanwhile.' : 'Shall I think with it when it is here?'}</p>
              </div>
            </header>
            <div className="asks-actions">
              {!mine && sparky !== undefined && <button type="button" className="pill" autoFocus disabled={busy} onClick={() => run(() => window.perkos.bots.update(sparky.id, { runtime: 'builtin', model: '' }))}>Think with it</button>}
              <button type="button" className={mine ? 'pill' : 'ghost'} autoFocus={mine} onClick={onDone}>Continue</button>
              {others}
            </div>
          </>
        )}

        {advice.kind === 'connect' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div id="asks-model">
                <h1>I looked at this computer.</h1>
                <span className="asks-more">{advice.runtime.label} is installed and signed in.</span>
                <p>Connect it and I can think with it right now.</p>
              </div>
            </header>
            <ul className="asks-wills">
              <li><b>Will:</b> answer through your {advice.runtime.label}, with the account it is signed in to.</li>
              <li><b>Will not:</b> read, keep or pass on your sign-in.</li>
            </ul>
            <div className="asks-actions">
              <button type="button" className="pill" autoFocus aria-describedby="asks-model" disabled={busy} onKeyDown={event => { if (event.repeat) event.preventDefault() }} onClick={() => run(() => window.perkos.runtimes.act(advice.runtime.id, advice.action.id))}>{advice.action.label}</button>
              {others}
            </div>
            {advice.others.length > 0 && <p className="asks-hint">Also signed in here: {advice.others.map(each => each.label).join(', ')}. They are under Show other ways.</p>}
          </>
        )}

        {advice.kind === 'choose' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div>
                {advice.local === undefined
                  // This computer cannot run one at all: he says why, in the app's own words for it.
                  ? <><h1>I need a model to think with.</h1>{advice.why !== undefined && <span className="asks-more">{advice.why}</span>}<p>One online is the way to start.</p></>
                  : advice.small && advice.memoryGb !== undefined
                  ? <><h1>This computer has {Math.round(advice.memoryGb)} GB of memory.</h1><span className="asks-more">I think best with a model outside it.</span><p>Connect a subscription or a model.</p></>
                  : <><h1>I need a model to think with.</h1><p>There are two ways to start.</p></>}
              </div>
            </header>
            <ul className="asks-ways">
              {advice.local !== undefined && !advice.small && (
                <li className="asks-way" data-recommended="true">
                  <strong>On this computer <span className="option-tag">Recommended</span></strong>
                  <p>{advice.local.here === true ? `${advice.local.label} is on this computer already, and needs one more download to run.` : `${advice.local.label}, a ${gb(advice.local.sizeGb)} download.`}</p>
                  {advice.local.stopped !== undefined && (
                    <p className="asks-will">
                      <b>{advice.local.stopped.kept ? 'It stopped before the end' : advice.local.stopped.why === undefined ? 'It did not start' : 'It could not start'}{advice.local.stopped.why === undefined ? '.' : ':'}</b>
                      {advice.local.stopped.why === undefined ? '' : ` ${ended(advice.local.stopped.why)}`}
                      {advice.local.stopped.kept ? ' It goes on from where it was.' : ''}
                    </p>
                  )}
                  <p className="asks-will"><b>Will:</b> run here, with no account and no key.</p>
                  <p className="asks-will"><b>Will not:</b> send your messages anywhere.</p>
                  {/* The download goes on while the person does: the app opens, and Home says how far it is. */}
                  <button type="button" className="primary" disabled={busy} onClick={() => { if (advice.local !== undefined) download(advice.local.action) }}>{advice.local.stopped?.kept === true ? 'Continue the download' : 'Download it'}</button>
                </li>
              )}
              {freeWay}
            </ul>
            <div className="asks-actions">
              <button type="button" className="link-button" disabled={busy} onClick={onOpenConnections}>I have a key or a subscription</button>
              {others}
            </div>
          </>
        )}

        {advice.kind === 'offline' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div>
                <h1>I cannot reach the internet.</h1>
                <span className="asks-more">No model is on this computer yet.</span>
                <p>Connect and I will get one.</p>
              </div>
            </header>
            <div className="asks-actions">
              <button type="button" className="pill" autoFocus disabled={busy} onClick={() => run(async () => { setOnline(navigator.onLine); await window.perkos.runtimes.refresh() })}>Try again</button>
              {others}
            </div>
          </>
        )}

        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {(onBack !== undefined || skips) && (
          <nav className="asks-nav" aria-label="Other ways on">
            {onBack !== undefined && <button type="button" className="link-button" disabled={busy} onClick={onBack}>Back</button>}
            {skips && <button type="button" className="link-button" disabled={busy} onClick={onDone}>{advice.kind === 'offline' ? 'Open the app without me for now' : 'Skip for now'}</button>}
          </nav>
        )}
      </section>
    </main>
  )
}
