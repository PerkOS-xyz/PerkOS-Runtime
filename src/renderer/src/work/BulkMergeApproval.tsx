import { useEffect, useId, useRef, useState } from 'react'
import type { Project, Task } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import { acceptSelectedMerges, readyMerges, type MergeOutcome } from './bulk-merges'

/** Review and explicitly accept ready integrations in this project's current cycle. */
export function BulkMergeApproval({ project, tasks, onOpenTask }: {
  project: Project; tasks: readonly Task[]; onOpenTask: (task: Task) => void
}) {
  const onDevice = useOnDevice()
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [outcomes, setOutcomes] = useState<MergeOutcome[]>([])
  const [busy, setBusy] = useState(false)
  const [working, setWorking] = useState('')
  const submitting = useRef(false)
  const active = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  useEffect(() => () => { active.current = false }, [])
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [open])
  const ready = readyMerges(project, tasks)
  const chosen = ready.filter(target => selected.has(target.identity))
  if (onDevice || (!ready.length && !open)) return null

  const close = () => {
    active.current = false
    dialog.current?.close()
    setOpen(false)
  }
  const launch = () => {
    setSelected(new Set())
    setOutcomes([])
    setWorking('')
    setOpen(true)
  }
  const merge = async () => {
    if (submitting.current || !chosen.length) return
    submitting.current = true
    active.current = true
    setBusy(true)
    setOutcomes([])
    const targets = [...chosen]
    setWorking(`Processing ${targets.length} selected ${targets.length === 1 ? 'merge' : 'merges'}…`)
    let finished = 0
    try {
      await acceptSelectedMerges(window.perkos, project.id, targets, () => active.current, outcome => {
        finished++
        setOutcomes(previous => [...previous, outcome])
        setSelected(previous => new Set([...previous].filter(identity => identity !== outcome.target.identity)))
        setWorking(`Processed ${finished} of ${targets.length}.`)
      })
    } finally {
      setWorking(finished === targets.length ? `Processed ${finished} of ${targets.length}.`
        : `Stopped after ${finished} of ${targets.length}. Already accepted merges continue normally.`)
      submitting.current = false
      active.current = false
      setBusy(false)
    }
  }
  return <div className="bulk-merge-control">
    <button type="button" className="ghost" disabled={busy} onClick={launch}>Review ready merges ({ready.length})</button>
    {open && <dialog className="dialog bulk-merge-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); close() }}>
      <h2 id={titleId}>Merge selected changes</h2>
      <p id={descriptionId}>{project.name} · {project.merger?.name}. Review the pull requests below. Each selected merge keeps its existing checks and approval requirements.</p>
      <div className="bulk-merge-body">
        <label><input type="checkbox" disabled={busy || !ready.length} checked={ready.length > 0 && chosen.length === ready.length}
          onChange={event => setSelected(new Set(event.target.checked ? ready.map(target => target.identity) : []))} /> Select all ready merges</label>
        {!ready.length && <p>No ready merges remain.</p>}
        <ul className="bulk-merge-list">{ready.map(target => <li key={target.identity}>
          <label><input type="checkbox" disabled={busy} checked={selected.has(target.identity)}
            onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(target.identity); else next.delete(target.identity); return next })} />
            <strong>{target.code} {target.name}</strong></label>
          <p>{target.pr} · Head {target.head.slice(0, 12)}</p>
          {target.summary && <p>{target.summary}</p>}
          <button type="button" className="ghost" disabled={busy} onClick={() => {
            const task = tasks.find(task => task.id === target.taskId)
            if (task) { close(); onOpenTask(task) }
          }}>Open task and evidence</button>
        </li>)}</ul>
        {outcomes.length > 0 && <ul className="bulk-merge-results" aria-label="Merge results">{outcomes.map(outcome =>
          <li key={outcome.target.identity} role={outcome.state === 'failed' ? 'alert' : undefined}>
            <strong>{outcome.target.code} {outcome.target.name}</strong>: {outcome.message}
          </li>)}</ul>}
      </div>
      <p role="status">{working}</p>
      <div className="dialog-actions">
        <button type="button" className="ghost" autoFocus onClick={close}>{busy ? 'Stop remaining and close' : 'Close'}</button>
        <button type="button" className="primary" disabled={busy || !chosen.length} onClick={() => void merge()}>Merge selected ({chosen.length})</button>
      </div>
    </dialog>}
  </div>
}
