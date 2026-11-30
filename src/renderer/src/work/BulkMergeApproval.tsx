import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { Project, Task } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import type { BoardStore } from './activity-store'
import { acceptSelectedMerges, readyMerges, type MergeOutcome } from './bulk-merges'

/** Review and explicitly accept ready integrations in this project's current cycle. */
export function BulkMergeApproval({ boards, project, tasks, onOpenTask }: {
  boards: BoardStore; project: Project; tasks: readonly Task[]; onOpenTask: (task: Task) => void
}) {
  const onDevice = useOnDevice()
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [outcomes, setOutcomes] = useState<MergeOutcome[]>([])
  const [busy, setBusy] = useState(false)
  const [working, setWorking] = useState('')
  const submission = useRef<AbortController>(undefined)
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  useEffect(() => () => { submission.current?.abort() }, [])
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [open])
  const ready = readyMerges(project, tasks)
  const chosen = ready.filter(target => selected.has(target.identity))
  if (onDevice || (!ready.length && !open)) return null

  const close = () => {
    submission.current?.abort()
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
    if (submission.current || !chosen.length) return
    const controller = new AbortController()
    submission.current = controller
    setBusy(true)
    setOutcomes([])
    const targets = [...chosen]
    setWorking(`Sending ${targets.length} decisions. Integrations continue on the merger after acceptance.`)
    let finished = 0
    let accepted = 0
    let merged = 0
    let attention = 0
    try {
      await acceptSelectedMerges(window.perkos, boards, project.id, targets, controller.signal, outcome => {
        finished++
        if (outcome.state === 'accepted') accepted++
        else if (outcome.state === 'merged') merged++
        else attention++
        setOutcomes(previous => [...previous, outcome])
        setSelected(previous => new Set([...previous].filter(identity => identity !== outcome.target.identity)))
      }, (target, position, total) => setWorking(`Sending decision ${position} of ${total}: ${target.code || target.name}. Waiting for the merger to acknowledge it…`))
    } finally {
      setWorking(`${accepted} accepted; ${merged} merged; ${attention} need attention.${finished < targets.length ? ` ${targets.length - finished} decisions were not sent.` : ''} Accepted integrations continue on the board. Close this dialog to follow them.`)
      submission.current = undefined
      setBusy(false)
    }
  }
  return <div className="bulk-merge-control">
    <button type="button" className="ghost" disabled={busy} onClick={launch}>Review ready merges ({ready.length})</button>
    {open && <dialog className="dialog bulk-merge-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); close() }}>
      <h2 id={titleId}>Merge selected changes</h2>
      <p id={descriptionId}>{project.name} · {project.merger?.name}. Review the pull requests below. Acceptance starts integration on the merger; checks can take several minutes. Each selected merge keeps its existing approval requirements.</p>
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
          <li key={outcome.target.identity} role={outcome.state === 'failed' || outcome.state === 'unconfirmed' ? 'alert' : undefined}>
            <strong>{outcome.target.code} {outcome.target.name}</strong>: {outcome.message}
          </li>)}</ul>}
      </div>
      <p className="bulk-merge-status" role="status">
        {busy && <LoaderCircle className="bulk-merge-spinner" size={18} aria-hidden="true" />}
        <span>{working}</span>
      </p>
      <div className="dialog-actions">
        <button type="button" className="ghost" autoFocus onClick={close}>{busy ? 'Stop remaining and close' : 'Close'}</button>
        <button type="button" className="primary" aria-busy={busy} disabled={busy || !chosen.length} onClick={() => void merge()}>{busy ? 'Sending decisions…' : `Merge selected (${chosen.length})`}</button>
      </div>
    </dialog>}
  </div>
}
