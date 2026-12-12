import { useEffect, useId, useState } from 'react'
import type { Routine, RoutineDraft, Task } from '../../../shared/contract'
import { FOLDER_DELIVERY_FILES } from '../../../shared/folder-delivery'
import { nextRun, readRoutineFiles } from '../../../shared/routines'
import { useOnDevice } from '../remote/device'
import { SettingRow, SettingSelect, SettingSwitch } from '../settings/SettingControls'
import { crewOf, type Crew } from './crews'

const schedules = [{ value: 'hours', label: 'Every few hours' }, { value: 'daily', label: 'Every day' }]
const clockPart = (value: number) => String(value).padStart(2, '0')
const dateTime = (value: number) => new Date(value).toLocaleString()
const errorMessage = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)

export function ProjectRoutines({ projectId, crews, tasks, onOpenTask }: {
  projectId: string
  crews: Crew[]
  tasks: Task[]
  onOpenTask: (task: Task) => void
}) {
  const onDevice = useOnDevice()
  const [routines, setRoutines] = useState<Routine[]>()
  const [form, setForm] = useState<Routine | 'new'>()
  const [confirming, setConfirming] = useState<string>()
  const [agent, setAgent] = useState('')
  const [schedule, setSchedule] = useState('hours')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [formError, setFormError] = useState('')
  const [deliveryDraft, setDeliveryDraft] = useState<string>()
  const deliveryId = useId()
  const deliveryHelpId = `${deliveryId}-hint`
  const editing = form === 'new' ? undefined : form
  const draftFiles = deliveryDraft === undefined ? undefined
    : [...new Set(deliveryDraft.split(/\r?\n/).map(path => path.trim()).filter(Boolean))]
  const files = readRoutineFiles(draftFiles)
  const deliveryProblem = draftFiles === undefined || files !== undefined ? undefined
    : draftFiles.length > FOLDER_DELIVERY_FILES ? `Enter up to ${FOLDER_DELIVERY_FILES} files.`
    : 'Enter paths relative to the project folder.'
  const options = crews.flatMap(crew => crew.agents.map(bot => ({
    agentId: bot.id, ownerNode: crew.nodeId, value: JSON.stringify([crew.nodeId, bot.id]),
    label: `${bot.name} · ${crew.name}`,
  })))
  const chosen = options.find(option => option.value === agent)
  const api = window.perkos.routines

  useEffect(() => {
    if (busy) return
    if (api === undefined) { setError('Routines are unavailable.'); return }
    let active = true
    const refresh = () => api.list(projectId).then(rows => {
      if (active) setRoutines(rows)
    }, failure => {
      if (active) setError(errorMessage(failure))
    })
    void refresh()
    const timer = setInterval(refresh, 60_000)
    return () => { active = false; clearInterval(timer) }
  }, [api, busy, projectId])

  async function change(action: () => Promise<void>, report: (message: string) => void) {
    report('')
    setBusy(true)
    try { await action() }
    catch (failure) { report(errorMessage(failure)) }
    finally { setBusy(false) }
  }

  function openForm(routine?: Routine) {
    setAgent(routine === undefined ? options[0]?.value ?? '' : JSON.stringify([routine.ownerNode, routine.agentId]))
    setSchedule(routine?.every.kind ?? 'hours')
    setDeliveryDraft(undefined)
    setFormError('')
    setConfirming(undefined)
    setForm(routine ?? 'new')
  }

  return <section className="settings-body" role="tabpanel" aria-label="Routines">
    {routines?.length === 0 && <p>A routine creates a task for an agent on a repeating schedule.</p>}
    <div><button type="button" className="primary" disabled={busy || routines === undefined || form !== undefined}
      onClick={() => openForm()}>New routine</button></div>
    {form !== undefined && <form aria-label={editing === undefined ? 'New routine' : `Edit ${editing.name}`} onSubmit={event => {
      event.preventDefault()
      if (chosen === undefined || busy || deliveryProblem !== undefined) return
      const fields = new FormData(event.currentTarget)
      const [hour = 0, minute = 0] = String(fields.get('time')).split(':').map(Number)
      const every: Routine['every'] = schedule === 'daily'
        ? { kind: 'daily', hour, minute }
        : { kind: 'hours', hours: Number(fields.get('hours')) }
      void change(async () => {
        const draft: RoutineDraft = { name: String(fields.get('name')).trim(), prompt: String(fields.get('prompt')).trim(),
          agentId: chosen.agentId, ownerNode: chosen.ownerNode, every, enabled: editing?.enabled ?? true,
          ...(editing && { id: editing.id, acceptance: editing.acceptance }),
          ...(files !== undefined && { files }) }
        await api.save(projectId, draft)
        setForm(undefined)
      }, setFormError)
    }}>
      <label className="field">Name<input name="name" defaultValue={editing?.name} required maxLength={120} /></label>
      <label className="field">What to do<textarea name="prompt" defaultValue={editing?.prompt} required /></label>
      <div className="field">
        <label htmlFor={deliveryId}>Files to deliver</label>
        <textarea id={deliveryId} name="files" rows={3} aria-describedby={deliveryHelpId}
          aria-invalid={deliveryProblem !== undefined} value={deliveryDraft ?? editing?.files?.join('\n') ?? ''}
          onChange={event => setDeliveryDraft(event.target.value)} />
        <span id={deliveryHelpId} className={deliveryProblem === undefined ? 'field-hint' : 'error-line'}
          role={deliveryProblem === undefined ? undefined : 'alert'}>
          {deliveryProblem ?? 'Optional. Enter one path per line, relative to the project folder.'}
        </span>
      </div>
      <SettingRow label="Agent" help={options.length === 0 ? 'No agents are available for this project.' : null}>
        <SettingSelect label="Agent" options={options} value={agent} disabled={busy || options.length === 0} onChange={setAgent} />
      </SettingRow>
      <SettingRow label="How often" help={null}>
        <SettingSelect label="How often" options={schedules} value={schedule} disabled={busy} onChange={setSchedule} />
      </SettingRow>
      {schedule === 'daily'
        ? <label key="daily" className="field">Time<input type="time" name="time"
          defaultValue={editing?.every.kind === 'daily' ? `${clockPart(editing.every.hour)}:${clockPart(editing.every.minute)}` : '08:00'} required /></label>
        : <label key="hours" className="field">Hours<input type="number" name="hours" min={1} max={168}
          defaultValue={editing?.every.kind === 'hours' ? editing.every.hours : 6} required /></label>}
      {formError && <p className="error-line" role="alert">{formError}</p>}
      <div className="project-settings-actions">
        <button type="submit" className="primary" disabled={busy || chosen === undefined || deliveryProblem !== undefined}>Save</button>
        <button type="button" className="ghost" disabled={busy} onClick={() => setForm(undefined)}>Cancel</button>
      </div>
    </form>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {routines?.map(routine => {
      const { id, name, agentId, ownerNode, every, enabled, prompt, acceptance, files, lastRunAt, lastTaskId } = routine
      const task = tasks.find(task => task.id === lastTaskId && task.projectId === projectId)
      const owner = crewOf(crews, routine)
      const now = Date.now()
      const dueAt = nextRun(routine, now)
      const canCheckDueTime = every.kind === 'hours' || (!onDevice && owner?.local === true)
      const waitsForPreviousTask = enabled && canCheckDueTime && dueAt <= now && task !== undefined && task.status !== 'Done'
      const frequency = every.kind === 'hours' ? `Every ${every.hours === 1 ? 'hour' : `${every.hours} hours`}`
        : `Every day at ${clockPart(every.hour)}:${clockPart(every.minute)}`
      return <SettingRow key={id} label={name} help={<>
        {owner?.agents.find(agent => agent.id === agentId)?.name ?? agentId} · {owner?.name ?? ownerNode} · {frequency}<br />
        Last run: {lastRunAt === undefined ? 'Never' : dateTime(lastRunAt)} · Next run: {enabled ? dateTime(dueAt) : 'Off'}
        {task && <> · {waitsForPreviousTask && 'Waiting for '}<button type="button" className="link-button"
          onClick={() => onOpenTask(task)}>{task.code ?? task.name}</button></>}
        {files && files.length > 0 && <><br />Delivery files · {files.join(', ')}</>}
      </>}>
        <div className="computer-name-control">
          <SettingSwitch label={name} checked={enabled} disabled={busy || editing?.id === id} onChange={checked => void change(async () => {
            await api.save(projectId, { id, name, agentId, ownerNode, every, enabled: checked, prompt, acceptance })
          }, setError)} />
          <button type="button" className="ghost" aria-label={`Edit ${name}`} disabled={busy || form !== undefined}
            onClick={() => openForm(routine)}>Edit</button>
          {confirming === id ? <>
            <span>Delete {name}?</span>
            <button type="button" className="ghost" disabled={busy} onClick={() => void change(async () => {
              await api.remove(projectId, id)
              setConfirming(undefined)
            }, setError)}>Confirm delete</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(undefined)}>Cancel</button>
          </> : <button type="button" className="ghost" disabled={busy || editing?.id === id} onClick={() => setConfirming(id)}>Delete</button>}
        </div>
      </SettingRow>
    })}
  </section>
}
