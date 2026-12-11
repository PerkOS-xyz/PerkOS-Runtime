import { useId, useState } from 'react'
import { Check, ChevronDown, CircleAlert, Hourglass, MonitorSmartphone, Undo2 } from 'lucide-react'
import type { Bot, CoordinationMessage, Task } from '../../../shared/contract'
import { groupNotices, noticeParts, noticeSummary, plainNote, type NoticeKind } from '../../../shared/sparky-notes'
import { AgentOrb } from '../avatars/AgentOrb'
import { wasMerged } from '../../../shared/leftover'
import { savedFolderDelivery } from '../../../shared/review'
import { latestSendBackReason } from '../../../shared/review-reasons'

const ICON: Record<NoticeKind, typeof CircleAlert> = { computer: MonitorSmartphone, wait: Hourglass, rounds: Undo2, attention: CircleAlert }
const MORE: Record<NoticeKind, string> = { computer: 'details', wait: 'why it waits', rounds: 'reviewer note', attention: 'details' }

function folded(projectId: string): boolean {
  try { return localStorage.getItem(`perkos.sparkyNotes.folded.${projectId}`) === '1' } catch { return false }
}

function remember(projectId: string, value: boolean): void {
  try { localStorage.setItem(`perkos.sparkyNotes.folded.${projectId}`, value ? '1' : '0') } catch { /* A remembered fold is only a convenience. */ }
}

/** One thing Sparky needs from the person: what, why in a line, the long part folded, and what to do. */
function Note({ projectId, message, same, task, index, onOpen, onError, decisions, blocked }: {
  blocked: boolean
  decisions: React.ReactNode
  projectId: string
  message: CoordinationMessage
  /** Every notice this row stands for, itself included. */
  same: readonly CoordinationMessage[]
  task: Task | undefined
  index: number
  onOpen: (task: Task) => void
  onError: (message: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [working, setBusy] = useState(false)
  const busy = working || blocked
  const detailId = useId()
  const { kind, headline, detail } = noticeParts(message, task)
  const reason = kind === 'rounds' ? latestSendBackReason(task, message.ts) : undefined
  const Icon = ICON[kind]
  const run = (work: () => Promise<void>): void => {
    setBusy(true)
    void work().catch((failure: unknown) => { onError(failure instanceof Error ? failure.message : String(failure)); setBusy(false) })
  }
  return (
    <li className="sparky-note" data-kind={kind} style={{ '--i': index } as React.CSSProperties}>
      <span className="sparky-note-icon" aria-hidden="true"><Icon /></span>
      <div className="sparky-note-main">
        <div className="sparky-note-title">
          {task !== undefined && task.code !== undefined && <button type="button" className="sparky-note-code" onClick={() => onOpen(task)} title="Open the task">{task.code}</button>}
          <span className="sparky-note-task">{task?.name ?? 'Computer health'}</span>
          {same.length > 1 && <span className="sparky-note-times" title={`Reported ${same.length} times`}>×{same.length}</span>}
        </div>
        <p className="sparky-note-headline" title={headline}>{headline}{reason !== undefined && <> <span className="option-tag">{reason}</span></>}</p>
        {detail !== undefined && (
          <>
            <button type="button" className="sparky-note-more" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen(value => !value)}>
              {open ? 'Hide' : 'Show'} {MORE[kind]}<ChevronDown aria-hidden="true" />
            </button>
            {open && <div id={detailId} className="sparky-note-detail">{plainNote(detail)}</div>}
          </>
        )}
      </div>
      <div className="sparky-note-actions">
        {decisions}
        {message.action !== undefined && <button type="button" className="sparky-note-primary" disabled={busy} onClick={() => run(() => window.perkos.coordination.act(projectId, message.id))}>{message.action.label}</button>}
        {task !== undefined && <button type="button" className="ghost" onClick={() => onOpen(task)}>{savedFolderDelivery(task) ? 'Open review' : 'Open'}</button>}
        <button type="button" className="ghost sparky-note-done" disabled={busy} aria-label={message.action?.kind === 'accept-rule' ? 'Dismiss' : 'Done'} title={message.action?.kind === 'accept-rule' ? 'Dismiss' : 'Done: I dealt with it'} onClick={() => run(async () => { for (const each of same) await window.perkos.coordination.done(projectId, each.id) })}><Check aria-hidden="true" /></button>
      </div>
    </li>
  )
}

export function SparkyNotes({ projectId, sparky, questions, handled, tasks, onOpen, onError, initiallyExpanded = false, inNotifications = false, hideEmpty = false }: {
  projectId: string
  sparky: Bot | undefined
  questions: readonly CoordinationMessage[]
  handled: readonly CoordinationMessage[]
  initiallyExpanded?: boolean
  inNotifications?: boolean
  hideEmpty?: boolean
  tasks: readonly Task[]
  onOpen: (task: Task) => void
  onError: (message: string) => void
}) {
  const [isFolded, setFolded] = useState(() => !inNotifications && !initiallyExpanded && folded(projectId))
  const desktop = window.runtimeLifecycle !== undefined
  const [selected, setSelected] = useState<string[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string>()
  const [note, setNote] = useState('')
  const [report, setReport] = useState('')
  const listId = useId()
  if (questions.length === 0 && handled.length === 0 && !report && !inNotifications) return null
  // Notices that repeat each other are one row, and the count is of what needs the person, not of messages.
  const visible = questions.filter(message => !removed.includes(message.id))
  const rows = groupNotices(visible)
  const groups = inNotifications ? [
    { title: 'Needs your decision', group: rows.filter(row => row.message.action?.kind !== 'accept-rule') },
    { title: 'Suggestions to accept', group: rows.filter(row => row.message.action?.kind === 'accept-rule') },
  ] : [{ title: '', group: rows }]
  const summary = noticeSummary(visible)
  const eligible = (task: Task | undefined): task is Task => task !== undefined && (task.status === 'Review' || (task.status !== 'Done' && wasMerged(task))) && task.dispatchState !== 'working' && task.dispatchState !== 'queued'
  const chosen = tasks.filter(task => eligible(task) && rows.some(row => row.message.taskId === task.id && selected.includes(row.message.id)))
  const approve = chosen.filter(task => !wasMerged(task) && task.dispatchState !== 'awaiting_merge' && savedFolderDelivery(task) === undefined)
  const done = chosen.filter(wasMerged)
  const back = chosen.filter(task => !wasMerged(task))
  const decide = async (targets: Task[], action: 'approve' | 'back' | 'done', bulk = false): Promise<void> => {
    if (!desktop || busy || (action === 'back' && !note.trim())) return
    setBusy(true)
    setReport('')
    let succeeded = 0
    const failures: string[] = []
    for (const task of targets) {
      try {
        if (action === 'approve') await window.perkos.tasks.approve(task.id)
        else if (action === 'back') await window.perkos.tasks.sendBack(task.id, note.trim())
        else await window.perkos.tasks.update(task.id, { status: 'Done' })
        // Persist dismissal too, so an approved pull request does not ask again on reload.
        for (const message of questions.filter(message => message.taskId === task.id)) {
          await window.perkos.coordination.done(projectId, message.id)
        }
        const ids = questions.filter(message => message.taskId === task.id).map(message => message.id)
        setRemoved(previous => [...previous, ...ids])
        setSelected(previous => previous.filter(id => !ids.includes(id)))
        succeeded++
      } catch (failure) {
        const reason = failure instanceof Error ? failure.message : String(failure)
        setErrors(previous => ({ ...previous, [task.id]: reason }))
        failures.push(`${task.name}: ${reason}`)
      }
    }
    if (bulk) setReport(`${succeeded} succeeded${failures.length ? `; Failed: ${failures.join('; ')}` : ''}`)
    setBusy(false)
  }
  const noteForm = (targets: Task[], bulk = false): React.ReactNode => <form className="sparky-note-actions" onSubmit={event => { event.preventDefault(); void decide(targets, 'back', bulk) }}>
    <input aria-label="What should change?" autoFocus value={note} onChange={event => setNote(event.target.value)} disabled={busy} />
    <button className="sparky-note-primary" disabled={busy || !note.trim()} type="submit">Send back{bulk ? ` ${targets.length}` : ''}</button>
    <button className="ghost" type="button" disabled={busy} onClick={() => setEditing(undefined)}>Cancel</button>
  </form>
  const title = questions.length > 0 ? 'Sparky needs you' : handled.length > 0 ? 'Sparky handled it' : 'Sparky notices'
  const fold = (): void => { setFolded(value => { remember(projectId, !value); return !value }) }
  return (
    <section className="sparky-notes" aria-label={title} data-folded={isFolded}>
      <header>
        {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={22} />}
        <strong>{title}</strong>
        {questions.length > 0 && <span className="sparky-notes-count">{rows.length}</span>}
        {summary !== '' && <span className="sparky-notes-summary">{summary}</span>}
        {desktop && rows.length > 0 && <label><input type="checkbox" aria-label="Select all" disabled={busy} checked={rows.every(row => selected.includes(row.message.id))} onChange={event => setSelected(event.target.checked ? rows.map(row => row.message.id) : [])} />Select all</label>}
        {!inNotifications && questions.length > 0 && (
          <button type="button" className="ghost sparky-notes-fold" aria-expanded={!isFolded} aria-controls={listId} onClick={fold} title={isFolded ? 'Show what Sparky needs' : 'Fold away'}>
            {isFolded ? 'Show' : 'Fold'}<ChevronDown aria-hidden="true" />
          </button>
        )}
      </header>
      {desktop && (selected.length > 0 || report) && <div className="sparky-notes-bulk">
        <div className="sparky-note-actions">
          {approve.length > 0 && <button className="sparky-note-primary" disabled={busy} onClick={() => void decide(approve, 'approve', true)}>Approve {approve.length}</button>}
          {back.length > 0 && editing !== 'bulk' && <button className="ghost" disabled={busy} onClick={() => { setEditing('bulk'); setNote('') }}>Send back {back.length}</button>}
          {done.length > 0 && <button className="sparky-note-primary" disabled={busy} onClick={() => void decide(done, 'done', true)}>Mark {done.length} done</button>}
        </div>
        {editing === 'bulk' && back.length > 0 && noteForm(back, true)}
        {report && <p role="status">{report}</p>}
      </div>}
      {!isFolded && rows.length > 0 && <div id={listId} className="sparky-notes-groups">
        {groups.map(({ title, group }) => group.length > 0 && <div key={title}>
          {title && <h3 className="sparky-notes-group">{title}</h3>}
          <ol className="sparky-notes-list">
            {group.map(({ message, all }, index) => {
              const task = tasks.find(item => item.id === message.taskId)
              return <Note key={message.id} blocked={busy} projectId={projectId} message={message} same={all} task={task} index={index} onOpen={onOpen} onError={onError} decisions={desktop && <>
                <input type="checkbox" aria-label={`Select ${task?.name ?? 'Computer health'}`} disabled={busy} checked={selected.includes(message.id)} onChange={event => setSelected(previous => event.target.checked ? [...previous, message.id] : previous.filter(id => id !== message.id))} />
                {eligible(task) && <>
                  {wasMerged(task) ? <button className="sparky-note-primary" disabled={busy} onClick={() => void decide([task], 'done')}>Mark done</button> : <>
                    {task.dispatchState !== 'awaiting_merge' && savedFolderDelivery(task) === undefined && <button className="sparky-note-primary" disabled={busy} onClick={() => void decide([task], 'approve')}>{task.worktree === undefined ? 'Approve' : 'Approve and open a pull request'}</button>}
                    {editing === message.id ? noteForm([task]) : <button className="ghost" disabled={busy} onClick={() => { setEditing(message.id); setNote('') }}>Send back</button>}
                  </>}
                </>}
                {task !== undefined && errors[task.id] && <span className="error-line" role="alert">{errors[task.id]}</span>}
              </>} />
            })}
          </ol>
        </div>)}
      </div>}
      {inNotifications && !hideEmpty && rows.length === 0 && <p className="sparky-notes-empty">No notices from Sparky.</p>}
      {handled.length > 0 && (
        <details className="sparky-notes-handled">
          <summary>Sparky handled {handled.length} lately</summary>
          <ul>{handled.map(message => <li key={message.id}>{message.answer}</li>)}</ul>
        </details>
      )}
    </section>
  )
}
