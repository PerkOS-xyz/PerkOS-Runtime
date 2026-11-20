import { olderCliNotice } from "../../../shared/cli-version"
import { useState } from 'react'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { BuiltinModels } from './BuiltinModels'
import { ModelActionDetails } from './ModelActionDetails'
import { RuntimeActionButton } from './RuntimeActionButton'

const STATE_LABEL: Record<RuntimeStatus['state'], string> = {
  ready: 'Ready',
  busy: 'Working',
  'needs-setup': 'Needs setup',
  unavailable: 'Not installed',
}

function stateLabel(runtime: RuntimeStatus, action?: RuntimeAction): string {
  if (runtime.builtin !== undefined && runtime.state === 'unavailable') return "Can't run here"
  if (runtime.progress !== undefined) return 'Downloading'
  if (runtime.cooling?.length) return 'Usage limit reached'
  if (runtime.state === 'busy' && runtime.actions.some(item => item.id === 'cancel')) return 'Signing in'
  if (runtime.state === 'needs-setup') {
    if (action?.id === 'login') return 'Signed out'
    if (action?.id === 'connect') return 'Not connected'
    if (action?.id === 'start') return 'Stopped'
    if (action?.id === 'pull') return 'No models installed'
  }
  return STATE_LABEL[runtime.state]
}

/** How to install a model source: numbered steps, each command with a copy button. */
function SetupSteps({ steps }: { steps: NonNullable<RuntimeStatus['steps']> }) {
  const [copied, setCopied] = useState<number | undefined>()
  const copy = (index: number, command: string): void => {
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(index)
      setTimeout(() => setCopied(current => (current === index ? undefined : current)), 1600)
    })
  }
  return (
    <ol className="setup-steps">
      {steps.map((step, index) => (
        <li key={step.text}>
          <span>{step.text}</span>
          {step.command !== undefined && (
            <div className="setup-command">
              <code>{step.command}</code>
              <button type="button" className="ghost" onClick={() => copy(index, step.command ?? '')}>{copied === index ? 'Copied' : 'Copy'}</button>
            </div>
          )}
        </li>
      ))}
    </ol>
  )
}

export interface CliComparison {
  computer: string
  peers: Array<{ name: string; runtimes: RuntimeStatus[] }>
}

/** Settings, Models: one group of runtimes, what each can do now and the one next step. */
export function RuntimeSection({ id, title, lead, runtimes, cliComparison }: { id: string; title: string; lead: string; runtimes: RuntimeStatus[]; cliComparison?: CliComparison }) {
  const [error, setError] = useState<string | undefined>()

  const run = (runtime: RuntimeStatus, action: RuntimeAction): void => {
    setError(undefined)
    const task = action.href !== undefined ? window.perkos.openExternal(action.href) : window.perkos.runtimes.act(runtime.id, action.id)
    task.catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }
  /** Run one action by its id and say whether it worked; a failure shows in the section's error line. */
  const act = (runtime: RuntimeStatus, actionId: string): Promise<boolean> => {
    setError(undefined)
    return window.perkos.runtimes.act(runtime.id, actionId).then(() => true, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    })
  }

  return (
    <section className="settings-section" aria-labelledby={`${id}-title`}>
      <div className="conn-section-head">
        <h3 id={`${id}-title`}>{title}</h3>
        <p>{lead}</p>
      </div>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <div className="local-grid">
        {runtimes.map(runtime => {
          const notice = cliComparison && olderCliNotice(runtime, cliComparison.computer, cliComparison.peers)
          const action = runtime.actions.find(item => item.primary) ?? runtime.actions[0]
          const more = runtime.actions.filter(item => item !== action)
          const hasSteps = (runtime.steps?.length ?? 0) > 0
          return (
            <section aria-label={runtime.label} className={runtime.builtin !== undefined ? 'card builtin' : 'card'} key={runtime.id}>
              <div className="card-head">
                <strong>{runtime.label}</strong>
                <span className="badge" data-state={runtime.state}>{stateLabel(runtime, action)}</span>
              </div>
              <div className="where">{runtime.where}</div>
              {runtime.builtin !== undefined ? <BuiltinModels view={runtime.builtin} onAct={actionId => act(runtime, actionId)} onCheck={() => window.perkos.runtimes.refresh()} /> : (
                <>
                  <p>{runtime.detail}</p>
                  {runtime.cliVersion && <p>{runtime.label} {runtime.cliVersion}</p>}
                  {notice && <p>{notice}</p>}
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
                  <div className="actions">
                    {action === undefined
                      ? <button type="button" className="ghost" disabled>{runtime.state === 'busy' ? 'Please wait' : 'No action available'}</button>
                      : <RuntimeActionButton key={action.id} action={action} onRun={() => run(runtime, action)} />}
                  </div>
                  {(more.length > 0 || hasSteps) && <ModelActionDetails key={action?.id} label={hasSteps ? 'Setup details' : undefined}>
                    {hasSteps && runtime.steps !== undefined && <SetupSteps steps={runtime.steps} />}
                    {more.map(item => <RuntimeActionButton key={item.id} action={item} onRun={() => run(runtime, item)} />)}
                  </ModelActionDetails>}
                </>
              )}
            </section>
          )
        })}
      </div>
    </section>
  )
}
