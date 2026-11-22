import { useEffect, useState } from 'react'
import type { Routine, RoutineDraft, Task } from '../../../shared/contract'
import { nextRun } from '../../../shared/routines'
import { SettingRow, SettingSelect, SettingSwitch } from '../settings/SettingControls'
import { agentOf, crewOf, type Crew } from './crews'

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
  const [routines, setRoutines] = useState<Routine[]>()
  const [creating, setCreating] = useState(false)
  const [confirming, setConfirming] = useState<string>()
  const [agent, setAgent] = useState('')
  const [schedule, setSchedule] = useState('hours')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [formError, setFormError] = useState('')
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

  return <section className="settings-body" role="tabpanel" aria-label="Routines">
    {routines?.length === 0 && <p>A routine creates a task for an agent on a repeating schedule.</p>}
    <div><button type="button" className="primary" disabled={routines === undefined || creating} onClick={() => {
      setAgent(options[0]?.value ?? '')
      setSchedule('hours')
      setFormError('')
      setCreating(true)
    }}>New routine</button></div>
    {creating && <form aria-label="New routine" onSubmit={event => {
      event.preventDefault()
      if (chosen === undefined || busy) return
      const fields = new FormData(event.currentTarget)
      const [hour = 0, minute = 0] = String(fields.get('time')).split(':').map(Number)
      const every: Routine['every'] = schedule === 'daily'
        ? { kind: 'daily', hour, minute }
        : { kind: 'hours', hours: Number(fields.get('hours')) }
      void change(async () => {
        const draft: RoutineDraft = { name: String(fields.get('name')).trim(), prompt: String(fields.get('prompt')).trim(),
          agentId: chosen.agentId, ownerNode: chosen.ownerNode, every, enabled: true }
        await api.save(projectId, draft)
        setCreating(false)
      }, setFormError)
    }}>
      <label className="field">Name<input name="name" required maxLength={120} /></label>
      <label className="field">What to do<textarea name="prompt" required /></label>
      <SettingRow label="Agent" help={options.length === 0 ? 'No agents are available for this project.' : null}>
        <SettingSelect label="Agent" options={options} value={agent} disabled={busy || options.length === 0} onChange={setAgent} />
      </SettingRow>
      <SettingRow label="How often" help={null}>
        <SettingSelect label="How often" options={schedules} value={schedule} disabled={busy} onChange={setSchedule} />
      </SettingRow>
      {schedule === 'daily'
        ? <label key="daily" className="field">Time<input type="time" name="time" defaultValue="08:00" required /></label>
        : <label key="hours" className="field">Hours<input type="number" name="hours" min={1} max={168} defaultValue={6} required /></label>}
      {formError && <p className="error-line" role="alert">{formError}</p>}
      <div className="project-settings-actions">
        <button type="submit" className="primary" disabled={busy || chosen === undefined}>Save</button>
        <button type="button" className="ghost" disabled={busy} onClick={() => setCreating(false)}>Cancel</button>
      </div>
    </form>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {routines?.map(routine => {
      const { id, name, agentId, ownerNode, every, enabled, prompt, acceptance, lastRunAt, lastTaskId } = routine
      const task = tasks.find(task => task.id === lastTaskId && task.projectId === projectId)
      const frequency = every.kind === 'hours' ? `Every ${every.hours === 1 ? 'hour' : `${every.hours} hours`}`
        : `Every day at ${clockPart(every.hour)}:${clockPart(every.minute)}`
      return <SettingRow key={id} label={name} help={<>
        {agentOf(crews, routine)?.name ?? agentId} · {crewOf(crews, routine)?.name ?? ownerNode} · {frequency}<br />
        Last run: {lastRunAt === undefined ? 'Never' : dateTime(lastRunAt)} · Next run: {enabled ? dateTime(nextRun(routine, Date.now())) : 'Off'}
        {task && <> · <button type="button" className="link-button" onClick={() => onOpenTask(task)}>{task.code ?? task.name}</button></>}
      </>}>
        <div className="computer-name-control">
          <SettingSwitch label={name} checked={enabled} disabled={busy} onChange={checked => void change(async () => {
            await api.save(projectId, { id, name, agentId, ownerNode, every, enabled: checked, prompt, acceptance })
          }, setError)} />
          {confirming === id ? <>
            <span>Delete {name}?</span>
            <button type="button" className="ghost" disabled={busy} onClick={() => void change(async () => {
              await api.remove(projectId, id)
              setConfirming(undefined)
            }, setError)}>Confirm delete</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(undefined)}>Cancel</button>
          </> : <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(id)}>Delete</button>}
        </div>
      </SettingRow>
    })}
  </section>
}
