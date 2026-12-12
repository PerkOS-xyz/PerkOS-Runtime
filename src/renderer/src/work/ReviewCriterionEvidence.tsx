import { useCallback, useEffect, useId, useState } from 'react'
import type { Task } from '../../../shared/contract'
import { currentCapture, currentCheck, REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, type ReviewArtifact, type ReviewCaptureRef, type ReviewCheckReceipt, type ReviewCheckRef, type ReviewCheckState } from '../../../shared/review-criterion-evidence'
import { reviewDeliveryRevision } from '../../../shared/review'
import { reviewCriteria } from '../../../shared/review-feedback'
import { useOnDevice } from '../remote/device'
import { REVIEW_CRITERION_DIFF, type ReviewDiffRef } from '../../../shared/review-criterion-evidence'

export function SavedDiff({ taskId, projectId, diff, computer, linked, load }: {
  taskId: string; projectId: string; diff: ReviewDiffRef; computer: string; linked: boolean; load?: () => Promise<string>
}) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState<string | null>()
  const panel = useId()
  const { runId, revision, line, criterionHash, path, sha256, contentSha256, size } = diff

  useEffect(() => {
    if (!open) return
    let active = true
    const ref = { runId, revision, line, criterionHash, path, sha256, contentSha256, size }
    const stop = window.perkos.onEvent(event => {
      if (event.type !== 'node/reset' || event.nodeId !== computer) return
      active = false
      setText(null)
    })
    const request = load ? load() : linked ? window.perkos.nodes.call<string>(computer, REVIEW_CRITERION_DIFF, [taskId, projectId, ref])
      : window.perkos.tasks.reviewCriterionDiff(taskId, projectId, ref)
    void request.then(result => { if (active) setText(typeof result === 'string' && result !== '' ? result : null) })
      .catch(() => { if (active) setText(null) })
    return () => { active = false; stop() }
  }, [open, taskId, projectId, runId, revision, line, criterionHash, path, sha256, contentSha256, size, computer, linked, load])

  return <div>
    <button type="button" className="ghost" aria-expanded={open} aria-controls={panel}
      onClick={() => { if (open) setText(undefined); setOpen(!open) }}>
      {open ? 'Close saved diff' : 'Open saved diff'}
    </button>
    <div id={panel} hidden={!open}>
      {open && (text === undefined ? <p role="status">Opening saved diff…</p>
        : text === null ? <p role="alert">This saved diff is unavailable.</p>
          : <pre className="git-diff task-diff" tabIndex={0} aria-label={'Saved diff for ' + path}>{text}</pre>)}
    </div>
  </div>
}

export function SavedScreenshot({ taskId, projectId, capture, origin, label, load }: {
  taskId: string; projectId: string; capture: ReviewCaptureRef; origin: string | undefined; label: string; load?: () => Promise<string>
}) {
  const [open, setOpen] = useState(false)
  const [src, setSrc] = useState<string>()
  const [failed, setFailed] = useState(false)
  const { runId, revision, line, criterionHash, sha256 } = capture
  useEffect(() => {
    if (!open) return
    let active = true
    const ref = { runId, revision, line, criterionHash, sha256 }
    const stop = origin === undefined ? undefined : window.perkos.onEvent?.(event => {
      if (event.type !== 'node/reset' || event.nodeId !== origin) return
      active = false
      setSrc(undefined)
      setFailed(true)
    })
    const request = load ? load() : origin === undefined ? window.perkos.tasks.reviewCriterionCapture(taskId, projectId, ref)
      : window.perkos.nodes.call<string>(origin, REVIEW_CRITERION_CAPTURE, [taskId, projectId, ref])
    void request.then(data => {
      if (active) setSrc('data:image/png;base64,' + data)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false; stop?.() }
  }, [open, taskId, projectId, runId, revision, line, criterionHash, sha256, origin, load])

  if (!open) return <button type="button" className="ghost" onClick={() => setOpen(true)}>Open screenshot</button>
  return <div className="proof-shot">
    <button type="button" className="ghost" onClick={() => { setOpen(false); setSrc(undefined); setFailed(false) }}>Close screenshot</button>
    {failed ? <p role="alert">This saved screenshot is unavailable.</p>
      : src === undefined ? <p role="status">Opening saved screenshot…</p>
      : <img className="proof-thumbnail" src={src} alt={label} onError={() => setFailed(true)} />}
  </div>
}

export function SavedCheck({ taskId, projectId, check, origin, linked }: {
  taskId: string; projectId: string; check: ReviewCheckRef; origin: string | undefined; linked: boolean
}) {
  const { runId, revision, line, criterionHash, receipt } = check
  const load = useCallback(() => {
    const ref = { runId, revision, line, criterionHash, receipt }
    return linked && origin !== undefined ? window.perkos.nodes.call<ReviewCheckReceipt>(origin, REVIEW_CRITERION_CHECK, [taskId, projectId, ref])
      : window.perkos.tasks.reviewCriterionCheck(taskId, projectId, ref)
  }, [taskId, projectId, runId, revision, line, criterionHash, receipt, origin, linked])
  return <CheckReceipt origin={origin} load={load} />
}

export function CheckReceipt({ origin, load }: { origin?: string; load: () => Promise<ReviewCheckReceipt> }) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<ReviewCheckReceipt | null>()
  useEffect(() => {
    if (!open) return
    let active = true
    const stop = origin === undefined ? undefined : window.perkos.onEvent(event => {
      if (event.type === 'node/reset' && event.nodeId === origin) {
        active = false
        setResult(null)
      }
    })
    void load().then(data => { if (active) setResult(data) })
      .catch(() => { if (active) setResult(null) })
    return () => { active = false; stop?.() }
  }, [open, origin, load])

  if (!open) return <button type="button" className="ghost" onClick={() => setOpen(true)}>Open check receipt</button>
  return <div>
    <button type="button" className="ghost" onClick={() => { setOpen(false); setResult(undefined) }}>Close check receipt</button>
    {result === undefined ? <p role="status">Opening saved check receipt…</p>
      : result === null ? <p role="alert">This saved check receipt is unavailable.</p>
      : <p>{result.status === 'passed' ? 'Passed' : 'Failed'} · {new Date(result.finishedAt).toLocaleString()}
        {result.durationMs === undefined ? '' : ' · ' + result.durationMs.toLocaleString() + ' ms'}</p>}
  </div>
}

export function ReviewCriterionEvidence({ task, editable, diff, checks, linkedNode }: {
  task: Task; editable: boolean; linkedNode?: string; diff?: Extract<ReviewArtifact, { kind: 'diff' }>; checks?: Array<ReviewCheckState | null>
}) {
  const onDevice = useOnDevice()
  const [line, setLine] = useState('')
  const [choice, setChoice] = useState(diff === undefined ? '' : JSON.stringify(diff))
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const history = (task.reviewCriterionEvidence ?? []).flatMap(group => group.links
    .filter(item => linkedNode === undefined || item.artifact.kind === 'capture' || !onDevice)
    .map(item => ({ group, item })))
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
    {history.length > 0 && <ul>{history.map(({ group, item }) => <li
      key={JSON.stringify([task.projectId, task.id, group.runId, group.revision, item.line, item.criterionHash, item.label, item.artifact, item.captureComputer, item.checkComputer, item.savedDiff, linkedNode])}>
      Attempt {group.attempt} · {item.criterion} · {item.label}
      {!onDevice && item.artifact.kind === 'capture' && <SavedScreenshot taskId={task.id} projectId={task.projectId}
        label={item.label} origin={linkedNode === undefined ? undefined : item.captureComputer}
        capture={{ runId: group.runId, revision: group.revision, line: item.line, criterionHash: item.criterionHash, sha256: item.artifact.sha256 }} />}
      {!onDevice && item.artifact.kind === 'check' && <SavedCheck taskId={task.id} projectId={task.projectId}
        origin={item.checkComputer ?? linkedNode} linked={linkedNode !== undefined}
        check={{ runId: group.runId, revision: group.revision, line: item.line, criterionHash: item.criterionHash, receipt: item.artifact.receipt }} />}
      {!onDevice && item.artifact.kind === 'diff' && (item.savedDiff === undefined
        ? <p>This saved diff is unavailable.</p>
        : <SavedDiff taskId={task.id} projectId={task.projectId} computer={item.savedDiff.computer} linked={linkedNode !== undefined}
          diff={{ runId: group.runId, revision: group.revision, line: item.line, criterionHash: item.criterionHash,
            path: item.artifact.path, sha256: item.artifact.sha256, contentSha256: item.savedDiff.sha256, size: item.savedDiff.size }} />)}
    </li>)}</ul>}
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
