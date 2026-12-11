import { useState } from 'react'
import type { Task } from '../../../shared/contract'
import type { FolderDelivery } from '../../../shared/folder-delivery'
import { criterionEvidenceRevision, folderEvidenceFor, reviewCriteria } from '../../../shared/review-feedback'
import { FolderDeliveryCopy } from './FolderDeliveryCopy'

export function FolderCriterionEvidence({ task, delivery, editable, linked = false }: {
  task: Task; delivery: FolderDelivery; editable: boolean; linked?: boolean
}) {
  const [line, setLine] = useState('')
  const [path, setPath] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [saved, setSaved] = useState(false)
  const links = folderEvidenceFor(task, delivery.runId)
  const criteria = reviewCriteria(task.acceptance)
  const files = delivery.files.filter(file => file.stored)
  const origin = linked ? delivery.copiedOn : undefined
  const revision = editable && task.attempt?.runId === delivery.runId
    && (task.ownerNode === undefined || task.ownerNode === delivery.copiedOn) ? criterionEvidenceRevision(task) : undefined
  const canLink = revision !== undefined && criteria.length > 0 && files.length > 0
  if (!canLink && !links.length) return null

  async function link(): Promise<void> {
    const criterion = criteria.find(entry => String(entry.line) === line)
    const file = files.find(entry => entry.path === path)
    if (saving || revision === undefined || criterion === undefined || file === undefined) return
    setSaving(true)
    setSaved(false)
    setError(undefined)
    try {
      await window.perkos.tasks.linkFolderCriterionEvidence(task.id, revision, criterion, {
        kind: 'file', runId: delivery.runId, attempt: delivery.attempt, path: file.path, sha256: file.sha256,
      })
      setSaved(true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally { setSaving(false) }
  }

  return <section aria-label="Acceptance evidence">
    <h4>Acceptance evidence</h4>
    {links.length > 0 && <ul>{links.map(link => {
      const file = files.find(entry => entry.path === link.path && entry.sha256 === link.sha256)
      return <li key={link.line}>
        <span>{link.criterion} · {link.path}</span>
        {file !== undefined && (!linked || origin !== undefined) && (
          <FolderDeliveryCopy taskId={task.id} runId={delivery.runId} file={file} origin={origin} />
        )}
      </li>
    })}</ul>}
    {canLink && <div className="review-actions">
      <label>Acceptance criterion
        <select value={line} disabled={saving} onChange={event => { setLine(event.target.value); setSaved(false) }}>
          <option value="">Choose criterion</option>
          {criteria.map(criterion => <option key={criterion.line} value={criterion.line}>{criterion.text}</option>)}
        </select>
      </label>
      <label>Saved file
        <select value={path} disabled={saving} onChange={event => { setPath(event.target.value); setSaved(false) }}>
          <option value="">Choose file</option>
          {files.map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
        </select>
      </label>
      <button type="button" className="ghost" disabled={saving || line === '' || path === ''} onClick={() => void link()}>
        {saving ? 'Linking…' : 'Link evidence'}
      </button>
      {error !== undefined && <p role="alert">{error}</p>}
      {saved && <p role="status">Evidence linked.</p>}
    </div>}
  </section>
}
