import { useEffect, useState } from 'react'
import type { Bot, ConnectionView, RuntimeStatus } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { type ModelAdvice, modelAdvice, runtimeForSparky } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'
import { useOnDevice } from '../remote/device'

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
export function ModelStep({ runtimes, connections, sparky, onDone, onOthers, onOpenConnections }: {
  runtimes: RuntimeStatus[]
  connections: ConnectionView[]
  sparky: Bot | undefined
  onDone: () => void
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

  // The moment a model can answer and Sparky's cannot, Sparky takes the new one.
  const move = sparky === undefined || onDevice ? undefined : runtimeForSparky(sparky, runtimes)
  useEffect(() => {
    if (sparky === undefined || move === undefined) return
    window.perkos.bots.update(sparky.id, { runtime: move, model: '' }).catch((failure: unknown) => setError(reason(failure)))
  }, [sparky, move])

  const advice: ModelAdvice = modelAdvice(runtimes, online)
  const keyless = connections.find(item => item.providerId === KEYLESS)

  const run = (task: () => Promise<unknown>): void => {
    setError(undefined)
    setBusy(true)
    task().catch((failure: unknown) => setError(reason(failure))).finally(() => setBusy(false))
  }

  /** Start the model's download and go on: it continues behind the app, and Home says how far it is. */
  const download = (action: string): void => {
    setError(undefined)
    setBusy(true)
    const going = Symbol('going')
    const ended = window.perkos.runtimes.act('builtin', action).then(() => undefined, (failure: unknown) => ({ failure }))
    void Promise.race([ended, new Promise<typeof going>(resolve => setTimeout(() => resolve(going), REFUSAL_MS))]).then(first => {
      setBusy(false)
      if (first !== going && first !== undefined) setError(reason(first.failure))
      else onDone()
    })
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
            <div><h1>Finish setting up on the computer.</h1><span className="asks-more">The model I think with is chosen at the computer itself.</span></div>
          </header>
          <div className="asks-actions"><button type="button" className="pill" autoFocus onClick={onDone}>Back to the app</button></div>
        </section>
      </main>
    )
  }

  return (
    <main className="stage home asks" data-alone="true">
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

        {advice.kind === 'getting' && (
          <>
            <header className="home-sparky-head">
              {sparkyFace}
              <div>
                <h1>I am getting my model.</h1>
                <span className="asks-more" role="status">{advice.label}{advice.percent === undefined ? '' : `: ${advice.percent}%`}. I will answer as soon as it is here.</span>
                <p>You can go on meanwhile.</p>
              </div>
            </header>
            <div className="asks-actions">
              <button type="button" className="pill" autoFocus onClick={onDone}>Continue</button>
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
              <li><b>Will:</b> answer through your {advice.runtime.label}, on your plan.</li>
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
                  <p>{advice.local.label}, a {gb(advice.local.sizeGb)} download.</p>
                  {advice.local.stopped !== undefined && <p className="asks-will"><b>It stopped before the end{advice.local.stopped.why === undefined ? '.' : ':'}</b>{advice.local.stopped.why === undefined ? '' : ` ${advice.local.stopped.why}`} It goes on from where it was.</p>}
                  <p className="asks-will"><b>Will:</b> run here, with no account and no key.</p>
                  <p className="asks-will"><b>Will not:</b> send your messages anywhere.</p>
                  {/* The download goes on while the person does: the app opens, and Home says how far it is. */}
                  <button type="button" className="primary" disabled={busy} onClick={() => { if (advice.local !== undefined) download(advice.local.action) }}>{advice.local.stopped === undefined ? 'Download it' : 'Continue the download'}</button>
                </li>
              )}
              {freeWay}
            </ul>
            <div className="asks-actions">
              <button type="button" className="link-button" onClick={onOpenConnections}>I have a key or a subscription</button>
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
        {advice.kind !== 'ready' && advice.kind !== 'getting' && <button type="button" className="link-button asks-keep" onClick={onDone}>{advice.kind === 'offline' ? 'Open the app without me for now' : 'Skip for now'}</button>}
      </section>
    </main>
  )
}
