import { useEffect, useState } from 'react'
import { LINK_ACTIONS, type DeviceView, type LinkPermission, type LinkPermissionDraft, type RemoteStatus } from '../../../shared/contract'

type Choice = { id: string; name: string }

export function permissionSummary(permission: LinkPermissionDraft & { completed?: number }, pending = false): string {
  const count = (ids: 'all' | string[], name: string) => ids === 'all' ? 'all ' + name + 's' : ids.length + ' ' + name + (ids.length === 1 ? '' : 's')
  const scope = count(permission.agents, 'agent') + ', ' + count(permission.projects, 'project')
  const actions = permission.may.length === LINK_ACTIONS.length ? 'use and manage PerkOS' : permission.may.join(', ') || 'do nothing'
  const end = [
    permission.until === undefined ? undefined : new Date(permission.until).toLocaleString(),
    permission.taskLimit === undefined ? undefined : permission.taskLimit + (permission.taskLimit === 1 ? ' task' : ' tasks')
      + (pending || permission.completed === undefined ? '' : ' (' + permission.completed + ' done)'),
  ].filter(Boolean)
  return scope[0]!.toUpperCase() + scope.slice(1) + ', may ' + actions
    + (permission.cleanUp === true ? ', may clean up this computer' : '')
    + (end.length > 0 ? ', until ' + end.join(' or ') : pending ? ', no expiry' : '')
}

export function Selection({ label, choices, value, onChange, allowAll = true }: {
  label: string; choices: Choice[]; value: 'all' | string[]; onChange(value: 'all' | string[]): void; allowAll?: boolean
}) {
  return (
    <fieldset>
      <legend>{label}</legend>
      {allowAll && <label><input type="checkbox" checked={value === 'all'} onChange={event => onChange(event.target.checked ? 'all' : [])} /> All {label.toLowerCase()}</label>}
      {value !== 'all' && choices.map(({ id, name }) => (
        <label key={id}><input type="checkbox" checked={value.includes(id)} onChange={event => onChange(event.target.checked ? [...value, id] : value.filter(each => each !== id))} /> {name}</label>
      ))}
    </fieldset>
  )
}

export function LinkActions({ value, onChange }: {
  value: LinkPermissionDraft['may']; onChange(value: LinkPermissionDraft['may']): void
}) {
  return <fieldset>
    <legend>May</legend>
    {LINK_ACTIONS.map(action => <label key={action}>
      <input type="checkbox" checked={value.includes(action)} onChange={event =>
        onChange(event.target.checked ? [...value, action] : value.filter(each => each !== action))} /> {action}
    </label>)}
  </fieldset>
}

function localTime(at: number): string {
  const date = new Date(at)
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function EditPermission({ name, permission, save, close }: {
  name: string; permission: LinkPermission; save(value: LinkPermissionDraft): Promise<void>; close(): void
}) {
  const [draft, setDraft] = useState<LinkPermissionDraft>(permission)
  const [until, setUntil] = useState(permission.until === undefined ? '' : localTime(permission.until))
  const [limit, setLimit] = useState(permission.taskLimit?.toString() ?? '')
  const [choices, setChoices] = useState<{ agents: Choice[]; projects: Choice[] }>()
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    void Promise.all([window.perkos.bots.list(), window.perkos.projects.list()]).then(([agents, projects]) => {
      if (active) setChoices({ agents, projects })
    }, failure => { if (active) setError(String(failure)) })
    return () => { active = false }
  }, [])
  return (
    <form className="link-permission-form" aria-label={'Permission for ' + name} onSubmit={event => {
      event.preventDefault()
      setError(undefined)
      setSaving(true)
      void save({ ...draft, until: until === '' ? undefined : new Date(until).getTime(), taskLimit: limit === '' ? undefined : Number(limit) })
        .then(close, failure => { setError(failure instanceof Error ? failure.message : String(failure)); setSaving(false) })
    }}>
      {choices !== undefined && (['agents', 'projects'] as const).map(key => (
        <Selection key={key} label={key === 'agents' ? 'Agents' : 'Projects'} value={draft[key]} choices={choices[key]}
          onChange={value => setDraft(before => ({ ...before, [key]: value }))} />
      ))}
      <LinkActions value={draft.may} onChange={may => setDraft(before => ({ ...before, may }))} />
      <label><input type="checkbox" checked={draft.cleanUp === true}
        onChange={event => setDraft({ ...draft, cleanUp: event.target.checked ? true : undefined })} /> Allow this linked computer to run cleanup here</label>
      <label>End date and time <input type="datetime-local" value={until} onChange={event => setUntil(event.target.value)} /></label>
      <label>Completed task limit <input type="number" min="1" step="1" value={limit} onChange={event => setLimit(event.target.value)} /></label>
      {permission.completed > 0 && <span>Saving starts a new permission with a fresh task count.</span>}
      {error !== undefined && <span role="alert">{error}</span>}
      <div className="link-permission-actions">
        <button type="submit" className="primary" disabled={saving || choices === undefined}>Save</button>
        <button type="button" className="ghost" disabled={saving} onClick={close}>Cancel</button>
      </div>
    </form>
  )
}

export function LinkPermissionRow({ device, permission, setStatus }: {
  device: DeviceView; permission: LinkPermission; setStatus(status: RemoteStatus): void
}) {
  const [editing, setEditing] = useState(false)
  const [ending, setEnding] = useState(false)
  const [error, setError] = useState<string>()
  const end = permission.until !== undefined && permission.until <= Date.now()
    ? Math.min(permission.until, permission.endedAt ?? Infinity) : permission.endedAt
  return (
    <>
      <span>{permissionSummary(permission)}</span>
      {end !== undefined && <span role="status">This link’s permission ended on {new Date(end).toLocaleString()}.</span>}
      <div className="link-permission-actions">
        <button type="button" className="ghost" disabled={editing || ending} onClick={() => setEditing(true)}>Change permission</button>
        <button type="button" className="ghost" disabled={editing || ending || end !== undefined} onClick={() => {
          setEnding(true)
          setError(undefined)
          void window.perkos.remote.endLinkPermission(device.id).then(setStatus, failure => {
            setError(failure instanceof Error ? failure.message : String(failure))
          }).finally(() => setEnding(false))
        }}>End link</button>
      </div>
      {error !== undefined && <span role="alert">{error}</span>}
      {editing && <EditPermission name={device.name} permission={permission} close={() => setEditing(false)}
        save={async value => setStatus(await window.perkos.remote.setLinkPermission(device.id, value))} />}
    </>
  )
}
