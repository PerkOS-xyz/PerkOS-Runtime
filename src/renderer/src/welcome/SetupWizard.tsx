import { useEffect, useState } from 'react'
import type { Bot, ConnectionView, RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { answers, hasModel, runtimeForSparky } from '../../../shared/setup'
import { RuntimeActionButton } from '../settings/RuntimeActionButton'
import sparkyHead from '../avatars/sparky-head.webp'

/** The free provider the wizard connects in one click: it needs no account and no key. */
const KEYLESS = 'kilo'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/**
 * The setup step, as PerkOS Runtime's model card: Sparky's model, from this
 * computer or a free one online. Sparky moves to the first model that can
 * answer, so the person never has to wire it by hand.
 */
export function SetupWizard({ runtimes, connections, sparky, onDone, onOpenConnections, onBack }: {
  runtimes: RuntimeStatus[]
  connections: ConnectionView[]
  sparky: Bot | undefined
  onDone: () => void
  onOpenConnections: () => void
  /** Back to Sparky's one recommendation. Left out where this list is all there is. */
  onBack?: () => void
}) {
  const [error, setError] = useState<string | undefined>()
  const [connecting, setConnecting] = useState(false)
  const ready = hasModel(runtimes)
  const keyless = connections.find(item => item.providerId === KEYLESS)

  // The moment a model can answer and Sparky's cannot, Sparky takes the new one.
  const move = sparky === undefined ? undefined : runtimeForSparky(sparky, runtimes)
  useEffect(() => {
    if (sparky === undefined || move === undefined) return
    window.perkos.bots.update(sparky.id, { runtime: move, model: '' }).catch((failure: unknown) => setError(reason(failure)))
  }, [sparky, move])

  const act = (runtime: RuntimeStatus, action: RuntimeAction): void => {
    setError(undefined)
    const task = action.href !== undefined ? window.perkos.openExternal(action.href) : window.perkos.runtimes.act(runtime.id, action.id)
    task.catch((failure: unknown) => setError(reason(failure)))
  }
  const use = (runtimeId: string): void => {
    if (sparky === undefined) return
    setError(undefined)
    window.perkos.bots.update(sparky.id, { runtime: runtimeId, model: '' }).catch((failure: unknown) => setError(reason(failure)))
  }
  const connectKeyless = (): void => {
    setError(undefined)
    setConnecting(true)
    window.perkos.connections.connect(KEYLESS).catch((failure: unknown) => setError(reason(failure))).finally(() => setConnecting(false))
  }

  return (
    <main className="wizard">
      <section className="wz-card">
        <img className="wz-sparky" src={sparkyHead} alt="" width={84} height={84} />
        <span className="hero-kicker">Setup</span>
        <h2>Choose how Sparky thinks.</h2>
        <p className="lead">Sparky and your agents think with it. Start on this computer with no account, or with a free model online. Your subscriptions can join later.</p>
        <ul className="options">
          {runtimes.filter(runtime => runtime.subscription !== true || runtime.state !== 'unavailable').map(runtime => {
            const free = runtime.id === 'free'
            // One that is busy and still has a model answers too: the same rule the app answers by.
            const inUse = answers(runtime) && sparky?.runtime === runtime.id
            return (
              <li key={runtime.id} className="option" data-state={runtime.state} data-in-use={inUse}>
                <div className="option-head">
                  <strong>{free ? 'Free online' : runtime.label}</strong>
                  {runtime.id === 'builtin' && runtime.state !== 'ready' && <span className="option-tag">Recommended</span>}
                  {inUse ? <span className="option-tag ok">Sparky uses this</span> : runtime.state === 'ready' ? <span className="option-tag ok">Ready</span> : null}
                </div>
                <div className="option-where">{free ? 'Answers come from the provider' : runtime.where}</div>
                <p>{free && runtime.state !== 'ready' ? (keyless?.summary ?? runtime.detail) : runtime.detail}</p>
                {free && runtime.state !== 'ready' && keyless?.caveat !== undefined && <p className="option-caveat">{keyless.caveat}</p>}
                {runtime.progress !== undefined && (
                  <>
                    <div className="progress" role="progressbar" aria-valuenow={runtime.progress.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                      <i style={{ width: `${runtime.progress.percent ?? 4}%` }} />
                    </div>
                    <div className="progress-label">{runtime.progress.label}{runtime.progress.percent !== undefined ? ` · ${runtime.progress.percent}%` : ''}</div>
                  </>
                )}
                <div className="option-actions">
                  {answers(runtime) && !inUse && sparky !== undefined && <button type="button" className="ghost" onClick={() => use(runtime.id)}>Use for Sparky</button>}
                  {runtime.state !== 'ready' && !free && runtime.actions.map(action => <RuntimeActionButton key={action.id} action={action} onRun={() => act(runtime, action)} />)}
                  {free && runtime.state !== 'ready' && keyless !== undefined && (
                    <button type="button" className="primary" disabled={connecting} onClick={connectKeyless}>{connecting ? 'Connecting…' : `Connect ${keyless.label}`}</button>
                  )}
                  {free && <button type="button" className="link-button" onClick={onOpenConnections}>Use a free key from Groq, Google and more</button>}
                </div>
              </li>
            )
          })}
        </ul>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="wz-actions">
          <button type="button" className="pill" disabled={!ready} onClick={onDone}>Continue <span aria-hidden="true">→</span></button>
          {!ready && <button type="button" className="link-button" onClick={onDone}>Skip for now</button>}
          {onBack !== undefined && <button type="button" className="link-button" onClick={onBack}>Back to what Sparky suggests</button>}
        </div>
      </section>
    </main>
  )
}
