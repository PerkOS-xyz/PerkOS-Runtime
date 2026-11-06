import { useState } from 'react'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'

const STATE_LABEL: Record<RuntimeStatus['state'], string> = {
  ready: 'Ready',
  busy: 'Working',
  'needs-setup': 'Set up',
  unavailable: 'Not installed',
}

/** Settings, Models: one group of runtimes, what each can do now and the one next step. */
export function RuntimeSection({ id, title, lead, runtimes }: { id: string; title: string; lead: string; runtimes: RuntimeStatus[] }) {
  const [error, setError] = useState<string | undefined>()

  const run = (runtime: RuntimeStatus, action: RuntimeAction): void => {
    setError(undefined)
    const task = action.href !== undefined ? window.perkos.openExternal(action.href) : window.perkos.runtimes.act(runtime.id, action.id)
    task.catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  return (
    <section className="settings-section" aria-labelledby={`${id}-title`}>
      <div className="conn-section-head">
        <h3 id={`${id}-title`}>{title}</h3>
        <p>{lead}</p>
      </div>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <div className="local-grid">
        {runtimes.map(runtime => (
          <section className="card" key={runtime.id}>
            <div className="card-head">
              <strong>{runtime.label}</strong>
              <span className="badge" data-state={runtime.state}>{STATE_LABEL[runtime.state]}</span>
            </div>
            <div className="where">{runtime.where}</div>
            <p>{runtime.detail}</p>
            {runtime.progress !== undefined && (
              <>
                <div className="progress" role="progressbar" aria-valuenow={runtime.progress.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <i style={{ width: `${runtime.progress.percent ?? 4}%` }} />
                </div>
                <div className="progress-label">
                  {runtime.progress.label}
                  {runtime.progress.percent !== undefined ? ` · ${runtime.progress.percent}%` : ''}
                </div>
              </>
            )}
            {runtime.models.length > 0 && (
              <ul className="models" aria-label={`${runtime.label} models`}>
                {runtime.models.map(model => <li key={model}>{model}</li>)}
              </ul>
            )}
            {runtime.actions.length > 0 && (
              <div className="actions">
                {runtime.actions.map(action => (
                  <button key={action.id} type="button" className={action.primary === true ? 'primary' : 'ghost'} onClick={() => run(runtime, action)}>
                    {action.label}
                  </button>
                ))}
              </div>
            )}
          </section>
        ))}
      </div>
    </section>
  )
}
