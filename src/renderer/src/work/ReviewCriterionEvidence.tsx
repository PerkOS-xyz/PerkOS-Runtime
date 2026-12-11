import { useState } from 'react'
import type { Task } from '../../../shared/contract'
import { currentCapture, currentCheck, type ReviewArtifact, type ReviewCheckState } from '../../../shared/review-criterion-evidence'
import { reviewDeliveryRevision } from '../../../shared/review'
import { reviewCriteria } from '../../../shared/review-feedback'

export function ReviewCriterionEvidence({ task, editable, diff, checks }: {
  task: Task; editable: boolean; diff?: Extract<ReviewArtifact, { kind: 'diff' }>; checks?: Array<ReviewCheckState | null>
}) {
  const [line, setLine] = useState('')
  const [choice, setChoice] = useState(diff === undefined ? '' : JSON.stringify(diff))
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const history = task.reviewCriterionEvidence ?? []
  const criteria = reviewCriteria(task.acceptance)
  const artifacts: Array<{ artifact: ReviewArtifact; label: string }> = []
  for (const [index, proof] of (task.proof ?? []).entries()) {
    const check = checks?.[index]
    if ((check === undefined || check === 'verified' || check === 'receipt') &&
      proof.executionReceipt !== undefined && currentCheck(task, proof.executionReceipt) === proof) {
      artifacts.push({ artifact: { kind: 'check', receipt: proof.executionReceipt }, label: proof.label + ' (' + proof.status + ')' })
    }
    if (proof.image && currentCapture(task, proof.image.id) === proof) {
      artifacts.push({ artifact: { kind: 'capture', sha256: proof.image.id }, label: proof.label })
    }
  }
  if (diff !== undefined) artifacts.push({ artifact: diff, label: 'Diff · ' + diff.path })
  const canLink = editable && task.attempt !== undefined && criteria.length > 0 && artifacts.length > 0
  const selected = artifacts.find(entry => JSON.stringify(entry.artifact) === choice)?.artifact
  if (!canLink && history.length === 0) return null

  async function link() {
    const criterion = criteria.find(entry => String(entry.line) === line)
    if (!canLink || saving || criterion === undefined || selected === undefined) return
    setSaving(true)
    setMessage('')
    setError(false)
    try {
      await window.perkos.tasks.linkReviewCriterionEvidence(task.id, reviewDeliveryRevision(task), criterion, selected)
      setMessage('Evidence linked.')
    } catch (failure) {
      setError(true)
      setMessage(failure instanceof Error ? failure.message : String(failure))
    } finally { setSaving(false) }
  }

  return <section aria-label="Checks and artifact evidence">
    <h4>Checks and artifact evidence</h4>
    {history.length > 0 && <ul>{history.flatMap(group => group.links.map((item, index) =>
      <li key={group.revision + ':' + index}>Attempt {group.attempt} · {item.criterion} · {item.label}</li>))}</ul>}
    {canLink && <div className="review-actions">
      <label>Acceptance criterion
        <select value={line} disabled={saving} onChange={event => setLine(event.target.value)}>
          <option value="">Choose criterion</option>
          {criteria.map(criterion => <option key={criterion.line} value={criterion.line}>{criterion.text}</option>)}
        </select>
      </label>
      <label>Check or artifact
        <select value={choice} disabled={saving} onChange={event => setChoice(event.target.value)}>
          <option value="">Choose evidence</option>
          {artifacts.map(({ artifact, label }) => {
            const id = JSON.stringify(artifact)
            return <option key={id} value={id}>{label}</option>
          })}
        </select>
      </label>
      <button type="button" className="ghost" disabled={saving || line === '' || selected === undefined} onClick={() => void link()}>Link check or artifact</button>
    </div>}
    {message && <p role={error ? 'alert' : 'status'}>{message}</p>}
  </section>
}
