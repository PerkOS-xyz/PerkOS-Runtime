import { useId, useState } from 'react'
import { Check, ChevronDown, CircleAlert, Hourglass, MonitorSmartphone, Undo2 } from 'lucide-react'
import type { Bot, CoordinationMessage, Task } from '../../../shared/contract'
import { groupNotices, noticeParts, noticeSummary, plainNote, type NoticeKind } from '../../../shared/sparky-notes'
import { AgentOrb } from '../avatars/AgentOrb'

const ICON: Record<NoticeKind, typeof CircleAlert> = { computer: MonitorSmartphone, wait: Hourglass, rounds: Undo2, attention: CircleAlert }
const MORE: Record<NoticeKind, string> = { computer: 'details', wait: 'why it waits', rounds: 'reviewer note', attention: 'details' }

function folded(projectId: string): boolean {
  try { return localStorage.getItem(`perkos.sparkyNotes.folded.${projectId}`) === '1' } catch { return false }
}

function remember(projectId: string, value: boolean): void {
  try { localStorage.setItem(`perkos.sparkyNotes.folded.${projectId}`, value ? '1' : '0') } catch { /* A remembered fold is only a convenience. */ }
}

/** One thing Sparky needs from the person: what, why in a line, the long part folded, and what to do. */
function Note({ projectId, message, same, task, index, onOpen, onError }: {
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
  const [busy, setBusy] = useState(false)
  const detailId = useId()
  const { kind, headline, detail } = noticeParts(message, task)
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
        <p className="sparky-note-headline" title={headline}>{headline}</p>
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
        {message.action !== undefined && <button type="button" className="sparky-note-primary" disabled={busy} onClick={() => run(() => window.perkos.coordination.act(projectId, message.id))}>{message.action.label}</button>}
        {task !== undefined && <button type="button" className="ghost" onClick={() => onOpen(task)}>Open</button>}
        <button type="button" className="ghost sparky-note-done" disabled={busy} aria-label="Done" title="Done: I dealt with it" onClick={() => run(async () => { for (const each of same) await window.perkos.coordination.done(projectId, each.id) })}><Check aria-hidden="true" /></button>
      </div>
    </li>
  )
}

/**
 * What Sparky needs from the person in this project, above the board: a
 * short list that folds away, with what Sparky handled lately underneath.
 */
export function SparkyNotes({ projectId, sparky, questions, handled, tasks, onOpen, onError }: {
  projectId: string
  sparky: Bot | undefined
  questions: readonly CoordinationMessage[]
  handled: readonly CoordinationMessage[]
  tasks: readonly Task[]
  onOpen: (task: Task) => void
  onError: (message: string) => void
}) {
  const [isFolded, setFolded] = useState(() => folded(projectId))
  const listId = useId()
  if (questions.length === 0 && handled.length === 0) return null
  // Notices that repeat each other are one row, and the count is of what needs the person, not of messages.
  const rows = groupNotices(questions)
  const summary = noticeSummary(questions)
  const fold = (): void => { setFolded(value => { remember(projectId, !value); return !value }) }
  return (
    <section className="sparky-notes" aria-label={questions.length > 0 ? 'Sparky needs you' : 'Sparky handled it'} data-folded={isFolded}>
      <header>
        {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={22} />}
        <strong>{questions.length > 0 ? 'Sparky needs you' : 'Sparky handled it'}</strong>
        {questions.length > 0 && <span className="sparky-notes-count">{rows.length}</span>}
        {summary !== '' && <span className="sparky-notes-summary">{summary}</span>}
        {questions.length > 0 && (
          <button type="button" className="ghost sparky-notes-fold" aria-expanded={!isFolded} aria-controls={listId} onClick={fold} title={isFolded ? 'Show what Sparky needs' : 'Fold away'}>
            {isFolded ? 'Show' : 'Fold'}<ChevronDown aria-hidden="true" />
          </button>
        )}
      </header>
      {!isFolded && questions.length > 0 && (
        <ol id={listId} className="sparky-notes-list">
          {rows.map(({ message, all }, index) => <Note key={message.id} projectId={projectId} message={message} same={all} task={tasks.find(item => item.id === message.taskId)} index={index} onOpen={onOpen} onError={onError} />)}
        </ol>
      )}
      {handled.length > 0 && (
        <details className="sparky-notes-handled">
          <summary>Sparky handled {handled.length} lately</summary>
          <ul>{handled.map(message => <li key={message.id}>{message.answer}</li>)}</ul>
        </details>
      )}
    </section>
  )
}
