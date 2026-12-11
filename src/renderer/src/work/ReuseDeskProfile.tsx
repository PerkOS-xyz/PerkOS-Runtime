import { useId, useState } from 'react'
import type { DeskProfilePreview, DeskProfileSeat } from '../../../shared/desks'
import { ACCESS_LABEL } from '../../../shared/setup'

export function ReuseDeskProfile({ projectId, disabled }: { projectId: string; disabled: boolean }) {
  const id = useId()
  const [choices, setChoices] = useState<DeskProfileSeat[]>()
  const [seatId, setSeatId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [preview, setPreview] = useState<DeskProfilePreview>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const selected = choices?.find(seat => seat.id === seatId)

  function run(action: () => Promise<void>): void {
    setWorking(true)
    setError('')
    setSaved('')
    void action().catch((error: unknown) => {
      setPreview(undefined)
      setError(error instanceof Error ? error.message : String(error))
    }).finally(() => setWorking(false))
  }

  return <div>
    {choices === undefined ? <button type="button" className="ghost" disabled={disabled || working}
      onClick={() => run(async () => setChoices(await window.perkos.desks.reusableProfiles(projectId)))}>
      Reuse an agent profile
    </button> : choices.length === 0 ? <p>No vacant desk seat.</p> : <>
      <div className="field">
        <label htmlFor={id + '-seat'}>Vacant desk seat</label>
        <select id={id + '-seat'} value={seatId} disabled={disabled || working} onChange={event => {
          setSeatId(event.target.value)
          setAgentId('')
          setPreview(undefined)
          setError('')
        }}>
          <option value="">Choose a seat</option>
          {choices.map(seat => <option key={seat.id} value={seat.id}>{seat.name}</option>)}
        </select>
      </div>
      {selected !== undefined && (selected.profiles.length === 0 ? <p>No eligible profile on this computer.</p> : <div className="field">
        <label htmlFor={id + '-profile'}>Agent profile</label>
        <select id={id + '-profile'} value={agentId} disabled={disabled || working} onChange={event => {
          setAgentId(event.target.value)
          setPreview(undefined)
          setError('')
        }}>
          <option value="">Choose a profile</option>
          {selected.profiles.map(profile => <option key={profile.id} value={profile.id}>
            {profile.name}{profile.version === undefined ? '' : ` · v${profile.version}`}
          </option>)}
        </select>
      </div>)}
      {preview === undefined ? <button type="button" className="ghost" disabled={disabled || working || selected === undefined || !agentId}
        onClick={() => run(async () => setPreview(await window.perkos.desks.profilePreview(projectId, seatId, agentId)))}>
        Preview access
      </button> : <>
        <p><strong>{preview.profile.name}</strong> · {preview.runtime} · {preview.model ?? 'Default model'}</p>
        <ul aria-label="Project permission preview">
          <li>Project access: {ACCESS_LABEL[preview.access]}{preview.access === 'full' && ' · Any command on this computer and access to this user’s files and notes'}</li>
          <li>{preview.workspaceConfigured ? 'Project folder configured' : 'No project folder configured'}</li>
          {preview.reviewSeat && <li>Review runs in read-only mode.</li>}
          <li>{preview.allowedCommands} project command {preview.allowedCommands === 1 ? 'exception' : 'exceptions'}</li>
          {preview.sanitizeKnowledge && <li>Mask personal values in knowledge sent to online models.</li>}
          {preview.dailyTokens !== undefined && <li>{preview.dailyTokens.toLocaleString()} tokens per day</li>}
          {preview.integrations.length > 0 && <li>Integrations require their own review: {preview.integrations.join(', ')}</li>}
        </ul>
        <button type="button" className="primary" disabled={disabled || working}
          onClick={() => run(async () => {
            const assigned = await window.perkos.desks.assignProfile(projectId, seatId, agentId, preview.revision)
            setChoices(current => current?.filter(seat => seat.id !== assigned.seat)
              .map(seat => ({ ...seat, profiles: seat.profiles.filter(profile => profile.id !== assigned.agentId) })))
            setSaved(`${assigned.agentName} assigned to ${selected?.name ?? assigned.seat}.`)
            setSeatId('')
            setAgentId('')
            setPreview(undefined)
          })}>
          Assign profile
        </button>
      </>}
    </>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {saved && <p role="status">{saved}</p>}
  </div>
}
