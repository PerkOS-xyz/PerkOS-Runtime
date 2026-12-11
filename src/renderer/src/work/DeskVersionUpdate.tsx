import { useState } from 'react'
import type { DeskUpdatePreview } from '../../../shared/desks'

export function DeskVersionUpdate({ projectId, disabled }: { projectId: string; disabled: boolean }) {
  const [pending, setPending] = useState<{ id: string; details: DeskUpdatePreview }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  async function choose() {
    setPending(undefined)
    setError('')
    setSuccess('')
    setBusy(true)
    try {
      const id = await window.perkos.desks.importFile()
      if (id !== undefined) setPending({ id, details: await window.perkos.desks.updateFromFile(projectId, id) })
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  async function apply() {
    if (!pending) return
    setError('')
    setBusy(true)
    try {
      const result = await window.perkos.desks.updateFromFile(projectId, pending.id, pending.details.from)
      setSuccess(`Desk updated to version ${result.to}.`)
      setPending(undefined)
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  return <section aria-label="Desk version">
    <button type="button" className="ghost" disabled={disabled || busy} onClick={() => void choose()}>Choose Desk update file</button>
    {pending && <div>
      <p>{pending.details.name} · Version {pending.details.from} → {pending.details.to}</p>
      {pending.details.description && <p>{pending.details.description}</p>}
      {pending.details.changes.length > 0 && <ul>{pending.details.changes.map(change => <li key={change}>{change}</li>)}</ul>}
      <button type="button" disabled={disabled || busy} onClick={() => void apply()}>Apply Desk update</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => setPending(undefined)}>Cancel Desk update</button>
    </div>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {success && <p role="status">{success}</p>}
  </section>
}
