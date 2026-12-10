import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { CircleAlert, RefreshCw } from 'lucide-react'
import type { BuiltinModelView, BuiltinView } from '../../../shared/contract'
import { LocalInferenceControls } from './LocalInferenceControls'
import { ModelActionDetails } from './ModelActionDetails'
import { RuntimeActionButton } from './RuntimeActionButton'

/** A size as people read it: `18.6 GB`. */
const gb = (value: number): string => `${value.toFixed(1)} GB`
/** A computer's memory the way its owner knows it: `96 GB`. */
const whole = (value: number): string => `${Math.round(value)} GB`
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const modelSections = [
  { id: 'regular', heading: 'Regular', description: 'As their makers published them.' },
  { id: 'heretic', heading: 'Heretic', description: 'Open models changed so they do not refuse. Made by the community.' },
  { id: 'uncensored', heading: 'Uncensored', description: 'Models retrained not to refuse. Made by the community.' },
  { id: 'custom', heading: 'Your own', description: 'Models you added by address.' },
] as const

function CustomModelForm() {
  const [address, setAddress] = useState('')
  const [reading, setReading] = useState(false)
  const [error, setError] = useState<string>()
  const errorId = useId()

  const add = async (): Promise<void> => {
    if (reading || address.trim() === '') return
    setReading(true)
    setError(undefined)
    try {
      await window.perkos.runtimes.act('builtin', `custom:add:${address.trim()}`)
      setAddress('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setReading(false)
    }
  }

  return (
    <form className="bm-row" onSubmit={event => { event.preventDefault(); void add() }}>
      <div className="bm-main">
        <label className="field">Address of a .gguf file on Hugging Face
          <input value={address} readOnly={reading} aria-describedby={error === undefined ? undefined : errorId}
            onChange={event => { setAddress(event.target.value); setError(undefined) }} />
        </label>
        {reading && <p className="bm-status" role="status">Reading the file's details…</p>}
        {error !== undefined && <p className="error-line" id={errorId} role="alert">{error}</p>}
      </div>
      <button type="submit" className="ghost" disabled={reading || address.trim() === ''}>Add</button>
    </form>
  )
}

function HiddenModelSection({ section, heading, onAccept }: {
  section: BuiltinView['sections'][number]
  heading: string
  onAccept: () => void
}) {
  const warningId = useId()
  const [confirming, setConfirming] = useState(false)
  const verb = section.id === 'heretic' ? 'changed' : 'retrained'
  return (
    <div className="bm-row">
      <div className="bm-main">
        <div>{section.models} {section.models === 1 ? 'model' : 'models'}, hidden.</div>
        {confirming && <p id={warningId} className="bm-status" role="status">
          These models were {verb} by people in the community so they do not refuse requests. PerkOS did not make or review them. You are responsible for how you use them.
        </p>}
      </div>
      <button type="button" className="ghost" aria-describedby={confirming ? warningId : undefined}
        onBlur={() => setConfirming(false)}
        onKeyDown={event => { if (event.key === 'Escape') setConfirming(false) }}
        onClick={event => {
          if (confirming) {
            setConfirming(false)
            onAccept()
          } else {
            event.currentTarget.focus()
            setConfirming(true)
          }
        }}>
        {confirming ? `Yes, show ${heading} models` : `Show ${heading} models`}
      </button>
    </div>
  )
}

/** What the strip shows about the computer, as text, so two readings can be compared. */
export function facts(computer: BuiltinView['computer']): { chip: string; memory: string; disk: string | undefined } {
  const chip = computer.chip ?? (computer.appleSilicon ? 'Apple Silicon' : computer.system === 'macOS' ? 'Intel Mac' : `${computer.system}, ${computer.arch}`)
  return { chip, memory: whole(computer.memoryGb), disk: computer.freeDiskGb === undefined ? undefined : gb(computer.freeDiskGb) }
}

/** The sentence under a model's name: where it stands and what pressing its button does. */
function statusOf(model: BuiltinModelView, view: BuiltinView, current: BuiltinModelView | undefined): string {
  const { download } = model
  if (download?.state === 'running') return current === undefined ? 'Downloading. You can use it as soon as it is ready.' : `Downloading. ${current.label} stays in use until this one is ready.`
  if (download?.state === 'paused') return `Paused at ${gb(model.haveGb)} of ${gb(model.sizeGb)}. Resume to continue where it stopped.`
  if (download?.state === 'failed') return model.haveGb > 0 ? `Trying again continues from ${gb(model.haveGb)}.` : ''
  if (model.inUse) return model.loaded === undefined ? 'In use. It loads when an agent talks.' : `In use. Loaded now, ${model.loaded.context.toLocaleString('en-US')} tokens of context.`
  if (model.onDisk) return model.fitsMemory ? 'On this computer. Ready to use.' : 'On this computer but too big for its memory. You can delete it.'
  if (!model.fitsDisk) return `Not enough free disk. Needs ${gb(model.needDiskGb)} free, you have ${view.computer.freeDiskGb === undefined ? 'less' : gb(view.computer.freeDiskGb)}.`
  if (view.busy) return 'Waiting. Only one download runs at a time.'
  if (model.recommended) return `Recommended: the biggest this computer has room for.${current === undefined ? '' : ' Your current model keeps working while it downloads.'}`
  const recommended = view.models.find(each => each.recommended)
  return recommended !== undefined && model.sizeGb < recommended.sizeGb ? 'A smaller choice that uses less memory and disk.' : 'Not downloaded.'
}

function stateOf(model: BuiltinModelView, view: BuiltinView): string {
  if (model.download?.state === 'running') return 'Downloading'
  if (model.inUse) return 'In use'
  if (model.onDisk) return model.fitsMemory ? 'Ready' : 'Not enough memory'
  if (!model.fitsDisk) return 'Not enough disk space'
  if (view.busy) return 'Waiting'
  if (model.download?.state === 'paused') return 'Paused'
  if (model.download?.state === 'failed') return 'Download failed'
  return 'Not downloaded'
}

/**
 * Settings, Models: the built-in model's card. What this computer has, why
 * these models, and one row per model with where it stands and what can be
 * done with it. Nothing here downloads, switches or deletes by itself.
 *
 * @param view - what the runtime read: the computer and its models.
 * @param onAct - run one of the runtime's actions; resolves to whether it worked.
 * @param onCheck - read the computer again.
 */
export function BuiltinModels({ view, onAct, onCheck }: { view: BuiltinView; onAct: (actionId: string) => Promise<boolean>; onCheck: () => Promise<unknown> }) {
  const title = useId()
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState<{ text: string; failed?: boolean } | undefined>()
  const [said, setSaid] = useState('')
  const rows = useRef(new Map<string, HTMLLIElement>())
  const latest = useRef(view)
  latest.current = view

  // A download that ended is said once, for people who cannot see the row change.
  const before = useRef(view.models)
  useEffect(() => {
    for (const model of view.models) {
      const was = before.current.find(each => each.id === model.id)
      if (was?.download?.state !== 'running' || model.download?.state === 'running') continue
      if (model.onDisk) setSaid(`${model.label} is ready${model.inUse ? ' and in use' : ''}.`)
      else setSaid(model.download?.state === 'failed' ? `Download of ${model.label} stopped.` : `Download of ${model.label} paused.`)
    }
    before.current = view.models
  }, [view.models])

  const now = facts(view.computer)
  const current = view.models.find(model => model.inUse)
  const visible = view.models.filter(model => !view.sections.some(section => section.id === model.section && !section.accepted))
  const listed = visible.filter(model => model.unavailable === undefined)
  const cannot = visible.filter(model => model.unavailable !== undefined && model.section !== 'custom')
  const smallest = listed.at(-1)
  // Nothing here to use and no room to get anything: say how much room the smallest needs.
  const noRoom = listed.length > 0 && listed.every(model => !model.onDisk && !model.fitsDisk) && view.computer.freeDiskGb !== undefined && smallest !== undefined
  const share = Math.round((view.computer.budgetGb / view.computer.memoryGb) * 100)

  const check = async (): Promise<void> => {
    const was = facts(latest.current.computer)
    setChecking(true)
    try {
      // Long enough to see that something happened.
      await Promise.all([onCheck(), wait(600)])
      const is = facts(latest.current.computer)
      const changes = [
        ...(is.disk !== was.disk && is.disk !== undefined ? [`Free disk is now ${is.disk}${was.disk === undefined ? '' : ` (was ${was.disk})`}.`] : []),
        ...(is.memory !== was.memory ? [`Memory is now ${is.memory} (was ${was.memory}).`] : []),
      ]
      const text = `Checked at ${clock(Date.now())}. ${changes.length === 0 ? 'Nothing changed.' : changes.join(' ')}`
      setChecked({ text })
      setSaid(text)
    } catch (reason) {
      setChecked({ text: `Could not check this computer. ${reason instanceof Error ? reason.message : String(reason)}`, failed: true })
    } finally {
      setChecking(false)
    }
  }

  /** Run an action of a row, say what happened, and keep the keyboard on that row. */
  const run = async (model: BuiltinModelView, actionId: string, done: string, focusRow = false): Promise<void> => {
    if (!(await onAct(actionId))) return
    setSaid(done)
    if (focusRow) rows.current.get(model.id)?.focus()
  }

  const actionsOf = (model: BuiltinModelView, warningId: string | undefined): ReactNode => {
    if (model.unavailable !== undefined) return null
    const { download } = model
    if (download?.state === 'running') {
      return <button key="main" type="button" className="ghost" aria-label={`Cancel download of ${model.label}`} onClick={() => void run(model, 'cancel', `Download of ${model.label} paused.`)}>Cancel</button>
    }
    if (model.inUse) {
      if (model.loaded === undefined) return <button type="button" className="ghost" disabled>Free memory</button>
      return <button key="main" type="button" className="ghost" aria-label={`Free memory used by ${model.label}. It starts again when an agent talks.`} onClick={() => void run(model, 'stop', `${model.label} left memory. It starts again when an agent talks.`, true)}>Free memory</button>
    }
    if (model.onDisk) {
      const remove = <RuntimeActionButton
        action={{ id: `remove:${model.id}`, label: 'Delete', confirm: `Yes, delete ${model.label}` }}
        name={`Delete ${model.label}, frees ${gb(model.sizeGb)}`}
        onRun={() => void run(model, `remove:${model.id}`, `${model.label} deleted. ${gb(model.sizeGb)} freed.`, true)}
      />
      if (!model.fitsMemory) return remove
      return <>
        <button type="button" className="ghost" aria-label={`Use ${model.label}`} onClick={() => void run(model, `use:${model.id}`, `${model.label} is now in use. It loads when an agent talks.`, true)}>Use</button>
        <ModelActionDetails>{remove}</ModelActionDetails>
      </>
    }
    const again = download !== undefined
    const label = !again ? 'Download' : model.haveGb > 0 ? 'Resume' : 'Try again'
    const name = !again ? `Download ${model.label}, ${gb(model.sizeGb)}` : model.haveGb > 0 ? `Resume download of ${model.label}` : `Try downloading ${model.label} again`
    // The app offers; it only points at one button, and only while nothing is in use.
    const primary = current === undefined && (again || model.recommended)
    return <button key="main" type="button" className={primary ? 'primary' : 'ghost'} aria-label={name} aria-describedby={warningId} disabled={!model.fitsDisk || view.busy} onClick={() => void run(model, `install:${model.id}`, `Downloading ${model.label}.`)}>{label}</button>
  }

  return (
    <>
      <p>Runs on this computer with no other app, no account and no key. Nothing downloads, switches or deletes until you say so.</p>

      <div className="bm-machine" role="group" aria-label={`This computer: ${now.chip}, ${now.memory} of memory, ${now.disk === undefined ? 'free disk unknown' : `${now.disk} free disk`}`}>
        <dl className="bm-facts">
          <div><dt>Chip</dt><dd title={now.chip}>{now.chip}</dd></div>
          <div><dt>Memory</dt><dd>{now.memory}</dd></div>
          <div><dt>Free disk</dt><dd>{now.disk ?? 'Unknown'}</dd></div>
        </dl>
        <button type="button" className="ghost bm-check" disabled={checking} onClick={() => void check()}>
          <RefreshCw aria-hidden="true" />{checking ? 'Checking…' : 'Check this computer'}
        </button>
        {checked !== undefined && (checked.failed === true ? <p className="error-line bm-checked" role="alert">{checked.text}</p> : <p className="bm-checked">{checked.text}</p>)}
      </div>
      {now.disk === undefined && <p className="hint bm-why">Free disk could not be read. Downloads are still allowed.</p>}

      <>
        {view.computer.blocked !== undefined
        ? <p>{view.computer.blocked} Free online models and subscriptions are still available.</p>
        : (
          <>
            <p className="hint bm-why">
              {view.computer.appleSilicon
                ? `A model may use up to about ${gb(view.computer.budgetGb)} of your memory, which is ${share}%. Your other apps keep the rest.`
                : `Only ${smallest?.label ?? 'the small model'} is listed. Bigger models need an Apple Silicon Mac. A model may use up to about ${gb(view.computer.budgetGb)} of your memory, which is ${share}%.`}
            </p>
            {view.execution !== undefined && (
              <div className="bm-row">
                <div className="bm-main">
                  <label className="field">Memory profile
                    <select value={view.execution.profile} onChange={event => void onAct(`profile:${event.target.value}`)}>
                      <option value="balanced">Balanced</option>
                      <option value="low-memory">Low memory</option>
                    </select>
                  </label>
                  <p className="hint" aria-live="polite">
                    {view.execution.slots} {view.execution.slots === 1 ? 'request' : 'concurrent requests'} · {view.execution.context.toLocaleString()} tokens per request.
                    {view.execution.pending && ' Applies next time the model starts.'}
                  </p>
                </div>
              </div>
            )}
            <LocalInferenceControls model={current?.id} />
            {view.vision !== undefined && <div className="bm-row">
              <div className="bm-main">
                <strong>Local vision</strong>
                <p className="hint">{view.vision === 'missing' ? 'Read images with this model. The vision download is 672 MB.'
                  : view.vision === 'downloading' ? 'Downloading vision support…'
                    : view.vision === 'next-start' ? 'Vision applies next time the model starts.'
                      : 'Use Inspect image in the agent chat.'}</p>
              </div>
              {view.vision === 'missing' && <button type="button" className="ghost" disabled={view.busy} onClick={() => void onAct('vision:install')}>Download vision</button>}
              {view.vision === 'downloading' && <button type="button" className="ghost" onClick={() => void onAct('vision:cancel')}>Pause</button>}
            </div>}
            {noRoom && (
              <p className="conn-detail">
                <CircleAlert aria-hidden="true" />
                <span>Not enough free disk. Free up at least {gb(smallest.needDiskGb - (view.computer.freeDiskGb ?? 0))} to download {smallest.label}. Then press Check this computer.</span>
              </p>
            )}
            <div className="conn-eyebrow bm-title" id={title}>Models for this computer</div>
          </>
        )}
            {modelSections.map(({ id, heading, description }) => {
              const section = view.sections.find(section => section.id === id)
              const models = (id === 'custom' ? visible : listed).filter(model => model.section === id)
              if (id !== 'custom' && (view.computer.blocked !== undefined || (section === undefined && models.length === 0))) return null
              const headingId = `${title}-section-${id}`
              return (
                <section key={id} aria-labelledby={headingId}>
                  <div className="option-head">
                    <h4 className="bm-section-heading" id={headingId}>{heading}</h4>
                    {section?.accepted && <button type="button" className="ghost" aria-label={`Hide ${heading} models`}
                      onClick={() => void onAct(`section:hide:${id}`)}>Hide</button>}
                  </div>
                  {section?.accepted === false ? (
                    <HiddenModelSection section={section} heading={heading} onAccept={() => void onAct(`section:accept:${id}`)} />
                  ) : <p className="hint bm-section-description">{description}</p>}
                  {id === 'custom' && <CustomModelForm />}
                  {models.length > 0 && <ul className="bm-list" aria-labelledby={headingId}>
                    {models.map(model => {
                      const status = model.unavailable === 'system' ? 'Needs an Apple Silicon Mac.'
                        : model.unavailable === 'memory' ? `Needs about ${gb(model.needMemoryGb)} of memory.` : statusOf(model, view, current)
                      const warningId = model.unavailable === undefined && !model.onDisk && model.download === undefined && !model.tested ? `${title}-untested-${model.id}` : undefined
                      const removeId = `custom:remove:${model.id}`
                      const percent = model.download?.percent
                      const progress = model.download === undefined || model.download.state === 'failed' ? undefined
                        : percent === undefined ? 'Starting download'
                        : `${percent}% · ${gb(model.haveGb)} of ${gb(model.sizeGb)}${model.download.state === 'paused' ? ' · paused' : ''}`
                      return (
                        <li
                          key={model.id}
                          className="bm-row"
                          tabIndex={-1}
                          aria-labelledby={`${title}-${model.id}`}
                          data-in-use={model.inUse}
                          data-recommended={model.recommended && !model.inUse}
                          data-paused={model.download?.state === 'paused'}
                          ref={node => { if (node === null) rows.current.delete(model.id); else rows.current.set(model.id, node) }}
                        >
                          <div className="bm-main">
                            <div className="option-head">
                              <strong id={`${title}-${model.id}`}>{model.label}</strong>
                              {model.recommended && !model.inUse && <span className="option-tag">Recommended</span>}
                            </div>
                            <div className="bm-source">{model.source}{model.base === undefined ? null : ` · Based on ${model.base}`}</div>
                            <div className="option-where">
                              {gb(model.sizeGb)} {model.onDisk ? 'on disk' : 'download'}{model.usesGb === undefined ? '' : ` · uses about ${gb(model.usesGb)} of memory`}
                            </div>
                            {model.download?.state === 'failed' && <p className="error-line" role="alert">Download stopped. {model.download.failure}</p>}
                            {status !== '' && <p className="bm-status">{status}</p>}
                            {id === 'custom' && <p className="bm-note">Not reviewed by PerkOS. Check its license and who made it.</p>}
                            {model.thinks && <p className="bm-note">Thinks before it answers, so replies start a little later.</p>}
                          </div>
                          <div className="bm-acts">
                            {model.unavailable === undefined && <span className="model-state">{stateOf(model, view)}</span>}
                            {actionsOf(model, warningId)}
                            {id === 'custom' && <RuntimeActionButton key={removeId}
                              action={{ id: removeId, label: 'Remove from the list', confirm: `Yes, remove ${model.label} from the list` }}
                              name={`Remove ${model.label} from the list`}
                              onRun={() => void run(model, removeId, `${model.label} removed from the list.`)}
                            />}
                            {warningId !== undefined && <p className="bm-untested" id={warningId}>Not tested by PerkOS on this computer's engine yet. It may not load.</p>}
                          </div>
                          {progress !== undefined && (
                            <>
                              <div
                                className="progress"
                                role="progressbar"
                                aria-label={`Downloading ${model.label}`}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={percent ?? 0}
                                aria-valuetext={percent === undefined ? 'Starting' : `${percent} percent, ${gb(model.haveGb)} of ${gb(model.sizeGb)}`}
                              >
                                <i style={{ width: `${percent ?? 4}%` }} />
                              </div>
                              <div className="progress-label">{progress}</div>
                            </>
                          )}
                        </li>
                      )
                    })}
                  </ul>}
                </section>
              )
            })}
            {current !== undefined && listed.some(model => model.onDisk && !model.inUse) && <p className="hint bm-why">The model in use cannot be deleted. Use another one first.</p>}
            {cannot.length > 0 && (
              <details className="bm-more">
                <summary>Models this computer cannot run ({cannot.length})</summary>
                <ul>
                  {cannot.map(model => (
                    <li key={model.id}>
                      <div>{model.label} · {gb(model.sizeGb)}</div>
                      <div className="bm-source">{model.source}{model.base === undefined ? null : ` · Based on ${model.base}`}</div>
                      <div>{model.unavailable === 'system' ? 'Needs an Apple Silicon Mac.' : `Needs about ${gb(model.needMemoryGb)} of memory. This computer can use about ${gb(view.computer.budgetGb)}.`}</div>
                    </li>
                  ))}
                </ul>
              </details>
            )}
      </>
      <p className="bm-sr" role="status">{said}</p>
    </>
  )
}
