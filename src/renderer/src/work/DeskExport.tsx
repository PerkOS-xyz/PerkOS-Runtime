import { useState } from 'react'
import type { DeskExportOptions, DeskExportPreview } from '../../../shared/desks'

export function DeskExport({ projectId, fieldId, canUpdate, disabled }: {
  projectId: string; fieldId: string; canUpdate: boolean; disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<DeskExportOptions>({})
  const [preview, setPreview] = useState<DeskExportPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  async function prepare(next: DeskExportOptions) {
    setOpen(true)
    setOptions(next)
    setPreview(undefined)
    setSaved(false)
    setError('')
    setBusy(true)
    try { setPreview(await window.perkos.projects.previewDeskExport(projectId, next)) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }

  async function save() {
    if (preview === undefined) return
    setBusy(true)
    setError('')
    try {
      if (await window.perkos.projects.saveDeskExport(projectId, options, preview.sha256)) {
        setOpen(false)
        setPreview(undefined)
        setSaved(true)
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }

  return <div>
    <button id={fieldId} type="button" className="ghost" disabled={disabled || busy || open}
      aria-describedby={fieldId + '-hint'} onClick={() => void prepare({})}>Export as desk</button>
    {open && <div className="routing-choices">
      <label><input type="checkbox" checked={options.includeInstructions === true} disabled={disabled || busy}
        onChange={event => void prepare({ ...options, includeInstructions: event.target.checked })} />Include agent instructions</label>
      {canUpdate && <label><input type="checkbox" checked={options.asUpdate === true} disabled={disabled || busy}
        onChange={event => void prepare({ ...options, asUpdate: event.target.checked })} />Export the next version of this Desk</label>}
      {preview && <>
        <p className="hint"><code>{preview.name}</code></p>
        <pre className="desk-export-preview" tabIndex={0} aria-label="Desk file preview">{preview.json}</pre>
      </>}
      <div className="project-settings-actions">
        <button type="button" disabled={disabled || busy || preview === undefined || error !== ''} onClick={() => void save()}>Save Desk file</button>
        {error && <button type="button" className="ghost" disabled={disabled || busy} onClick={() => void prepare(options)}>Refresh preview</button>}
        <button type="button" className="ghost" disabled={busy} onClick={() => {
          setOpen(false)
          setPreview(undefined)
          setError('')
        }}>Cancel export</button>
      </div>
    </div>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {saved && <p role="status">Desk file saved.</p>}
  </div>
}
