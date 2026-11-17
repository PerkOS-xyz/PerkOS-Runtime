import { useNodes } from "../nodes/useNodes"
import { useComputer } from "../nodes/useComputer"
import { olderCliNotice } from "../../../shared/cli-version"
import { useState } from 'react'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { BuiltinModels } from './BuiltinModels'
import { RuntimeActionButton } from './RuntimeActionButton'

const STATE_LABEL: Record<RuntimeStatus['state'], string> = {
  ready: 'Ready',
  busy: 'Working',
  'needs-setup': 'Set up',
  unavailable: 'Not installed',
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

/** Settings, Models: one group of runtimes, what each can do now and the one next step. */
export function RuntimeSection({ id, title, lead, runtimes }: { id: string; title: string; lead: string; runtimes: RuntimeStatus[] }) {
  const { nodes, teams } = useNodes()
  const computer = useComputer()
  const peers = nodes.map(node => ({ name: node.name, runtimes: teams[node.id]?.runtimes ?? [] }))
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
        {runtimes.map(runtime => (
          <section className={runtime.builtin !== undefined ? 'card builtin' : 'card'} key={runtime.id}>
            <div className="card-head">
              <strong>{runtime.label}</strong>
              <span className="badge" data-state={runtime.state}>{runtime.builtin !== undefined && runtime.state === 'unavailable' ? "Can't run here" : STATE_LABEL[runtime.state]}</span>
            </div>
            <div className="where">{runtime.where}</div>
            {runtime.builtin !== undefined ? <BuiltinModels view={runtime.builtin} onAct={actionId => act(runtime, actionId)} onCheck={() => window.perkos.runtimes.refresh()} /> : (
              <>
                <p>{runtime.detail}</p>
                {runtime.cliVersion && <p>{runtime.label} {runtime.cliVersion}</p>}
                {olderCliNotice(runtime, computer.name ?? "this computer", peers) && <p>{olderCliNotice(runtime, computer.name ?? "this computer", peers)}</p>}
                {runtime.steps !== undefined && runtime.steps.length > 0 && <SetupSteps steps={runtime.steps} />}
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
                    {runtime.actions.map(action => <RuntimeActionButton key={action.id} action={action} onRun={() => run(runtime, action)} />)}
                  </div>
                )}
              </>
            )}
          </section>
        ))}
      </div>
    </section>
  )
}
