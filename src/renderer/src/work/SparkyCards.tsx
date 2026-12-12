/**
 * What the app draws in a project's Sparky chat: where the project stands, what happened since, and what the
 * person's buttons did. Every button is a call the person's own click already makes on the board, run from this
 * window after they confirm it; Sparky's model never presses any of them.
 */
import { useState } from 'react'
import { Check, CircleAlert, ExternalLink, GitMerge, RotateCcw, Sparkles } from 'lucide-react'
import type { ChatMessage, Task } from '../../../shared/contract'
import { reviewExit } from '../../../shared/review-exits'
import { reviewAgainRevision, savedFolderDelivery } from '../../../shared/review'
import { ACTION_LABELS, actionsFor, canDo, type Decision, type DeskAction, forDesk, type NewsItem, type SparkyStatus, type StatusItem, statusLines } from '../../../shared/sparky-status'
import { isBuilderWait } from '../../../shared/activity'
import { pullLabel, taskLabel } from '../../../shared/tasks'

/** A button pressed on a card: what to do, and the tasks it may be done for. */
export interface Asked {
  action: DeskAction
  decision: Decision
  targets: Array<{ task: Task; item: StatusItem }>
}

/** Only the computer's own window approves: a paired phone or browser does not see the button. */
export const atTheWindow = (): boolean => typeof window !== 'undefined' && window.runtimeLifecycle !== undefined

const reason = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')

/**
 * Carry out a confirmed button, one task after another, with the same calls the board makes, then say in the chat
 * what was done and what could not be.
 * @param onStep - told after each task, for the progress ring.
 * @returns the tasks done and those that failed, with why.
 */
export async function runDecision(projectId: string, asked: Asked, taskIds: readonly string[], note: string, onStep?: (done: number, total: number) => void): Promise<{ done: string[]; failed: Array<{ taskId: string; reason: string }> }> {
  const chosen = asked.targets.filter(target => taskIds.includes(target.task.id))
  const done: string[] = []
  const failed: Array<{ taskId: string; reason: string }> = []
  const settle = async (item: StatusItem): Promise<void> => {
    // Sparky's questions about the task are answered by what the person did.
    for (const message of item.messages ?? []) await window.perkos.coordination.done(projectId, message.id).catch(() => undefined)
  }
  for (const [index, { task, item }] of chosen.entries()) {
    try {
      if (asked.action === 'approve') {
        if (savedFolderDelivery(task) !== undefined) throw new Error('Open Review to inspect and approve the saved delivery.')
        await window.perkos.tasks.approve(task.id)
        await settle(item)
      } else if (asked.action === 'review-again') {
        const message = item.messages?.find(each => each.action === 'review-again')
        if (message !== undefined) await window.perkos.coordination.act(projectId, message.id)
        else if (atTheWindow()) {
          const api = window.perkos.tasks
          const request = api.requestReviewAgain ?? api.reviewAgainExact
          try { await request(task.id, reviewAgainRevision(task)) }
          catch (failure) {
            const saved = await api.pendingReviewAgain?.(task.id).catch(() => undefined)
            if (saved !== undefined) throw new Error(reason(failure) + ' Open the task to check the earlier review request.')
            throw failure
          }
        } else await window.perkos.tasks.reviewAgain(task.id)
      } else if (asked.action === 'drop-wait') {
        const message = item.messages?.find(each => each.action === 'drop-wait')
        if (message !== undefined) await window.perkos.coordination.act(projectId, message.id)
        else await window.perkos.tasks.update(task.id, { parents: (task.parents ?? []).filter(id => id !== item.parentId) })
      } else if (asked.action === 'start') {
        await window.perkos.tasks.start(task.id)
      } else {
        await window.perkos.tasks.sendBack(task.id, note.trim())
        await settle(item)
      }
      done.push(task.id)
    } catch (failure) {
      failed.push({ taskId: task.id, reason: reason(failure) })
    }
    onStep?.(index + 1, chosen.length)
  }
  await window.perkos.projects.sparky.did(projectId, asked.action, done, failed, asked.action === 'send-back' ? note.trim() : undefined).catch(() => undefined)
  return { done, failed }
}

/** What each button does, said before the person confirms it. */
const WHAT: Readonly<Record<DeskAction, string>> = {
  approve: 'Each one is approved as if you pressed Approve on its card. Work in a repository opens its pull request.',
  'review-again': 'Each one gets a fresh review.',
  'drop-wait': 'Each one stops waiting for the stuck task and can start.',
  start: 'Each one starts with its agent.',
  'send-back': 'Each one goes back to its builder with your note.',
}

/** The note a send back starts with, for causes where the app already knows what the builder must do. */
function suggestedNote(asked: Asked): string {
  if (asked.action !== 'send-back' || (asked.decision !== 'conflicts' && asked.decision !== 'checks')) return ''
  const notes = [...new Set(asked.targets.flatMap(({ task }) => {
    const note = task.reviewNotice === undefined ? undefined : reviewExit(task.reviewNotice).note
    return note === undefined ? [] : [note]
  }))]
  return notes.length === 1 ? notes[0]! : ''
}

/** The confirm before a button runs: the tasks it is for, each one can be left out, and the note for a send back. */
export function DecisionDialog({ asked, onCancel, onConfirm }: {
  asked: Asked
  onCancel: () => void
  onConfirm: (taskIds: string[], note: string) => void
}) {
  const [chosen, setChosen] = useState(() => asked.targets.map(target => target.task.id))
  const [note, setNote] = useState(() => suggestedNote(asked))
  const needsNote = asked.action === 'send-back'
  const ready = chosen.length > 0 && (!needsNote || note.trim() !== '')
  let settled = false
  const finish = (action: () => void): void => {
    if (settled) return
    settled = true
    action()
  }
  const label = ACTION_LABELS[asked.action]
  return (
    <dialog className="dialog sparky-confirm" aria-labelledby="sparky-confirm-title"
      ref={element => { if (element && !element.open) element.showModal() }}
      onCancel={event => { event.preventDefault(); finish(onCancel) }}>
      <h2 id="sparky-confirm-title">{label} {asked.targets.length === 1 ? taskLabel(asked.targets[0]!.task) : `${asked.targets.length} tasks`}?</h2>
      <p>{WHAT[asked.action]}</p>
      <ul className="sparky-confirm-list">
        {asked.targets.map(({ task, item }) => (
          <li key={task.id}>
            <label>
              <input type="checkbox" checked={chosen.includes(task.id)} onChange={event => setChosen(current => event.target.checked ? [...current, task.id] : current.filter(id => id !== task.id))} />
              <span><b>{taskLabel(task)}</b><small>{item.reason}</small></span>
            </label>
          </li>
        ))}
      </ul>
      {needsNote && (
        <label className="sparky-confirm-note">
          <span>Your note for the builder</span>
          <textarea rows={3} value={note} maxLength={1000} onChange={event => setNote(event.target.value)} placeholder="What should change" />
        </label>
      )}
      <div className="dialog-actions">
        <button type="button" className="ghost" autoFocus onClick={() => finish(onCancel)}>Cancel</button>
        <button type="button" className="primary" disabled={!ready} onClick={() => finish(() => onConfirm(chosen, note))}>{label} {chosen.length}</button>
      </div>
    </dialog>
  )
}

const openPull = (url: string): void => void window.perkos.openExternal(url).catch(() => undefined)

function PullLink({ pr }: { pr: string | undefined }) {
  const label = pullLabel(pr)
  if (pr === undefined || label === '') return null
  return <button type="button" className="sparky-pr" onClick={() => openPull(pr)} title={`Open ${label} on GitHub`}>{label}<ExternalLink aria-hidden="true" /></button>
}

/**
 * Where the project stands, as the app worked it out: merged, running, and what waits on the person by kind, with
 * the buttons that apply to each task as it is now.
 * @param groups - the groups the project's desk shows.
 */
export function StatusCard({ status, tasks, groups, onAsk, onOpenReview }: {
  status: SparkyStatus
  tasks: readonly Task[]
  groups?: readonly Decision[]
  onAsk: (asked: Asked) => void
  onOpenReview?: (task: Task) => void
}) {
  const shown = forDesk(status, groups)
  const desktop = atTheWindow()
  const current = (item: StatusItem): Task | undefined => (item.taskId === undefined ? undefined : tasks.find(task => task.id === item.taskId))
  const can = (action: DeskAction, item: StatusItem): Task | undefined => {
    if (action === 'approve' && !desktop) return undefined
    const task = current(item)
    return task !== undefined && canDo(action, task, item, tasks)
      && (action !== 'approve' || savedFolderDelivery(task) === undefined) ? task : undefined
  }
  const time = new Date(status.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const lines = statusLines(shown)
  const open = new Map(shown.summary?.open.map(item => [item.taskId, item]))
  const grouped = new Set(shown.groups.flatMap(group => group.items.map(item => item.taskId)))
  const running = shown.running.filter(item => !grouped.has(item.taskId))
  const listed = new Set([...grouped, ...running.map(item => item.taskId)])
  const remaining = [...open.values()].filter(item => !listed.has(item.taskId))
  return (
    <section className="sparky-card sparky-status" aria-label="Where the project stands">
      <header className="sparky-card-head"><span>Where it stands</span><time dateTime={new Date(status.at).toISOString()}>{time}</time></header>
      {lines !== undefined && <div className="sparky-block"><div>{lines.counts}</div><div>{lines.needs}</div></div>}
      {lines?.idle !== undefined && <div className="sparky-block">{lines.idle}</div>}
      {shown.localUpdate !== undefined && <p className="sparky-block">{shown.localUpdate}</p>}
      {shown.mainThreadWarning !== undefined && <p className="sparky-block">{shown.mainThreadWarning}</p>}
      {running.length > 0 && (
        <div className="sparky-block" data-block="running">
          <h3>Running now <span className="sparky-count">{running.length}</span></h3>
          <ul>{running.map(item => {
            const wait = item.state === 'queued' && isBuilderWait(item.activity) ? item.activity : undefined
            return (
              <li key={item.taskId} className={wait ? 'sparky-builder-wait' : undefined}>
                <i className="sparky-pulse" data-state={item.state} aria-hidden="true" />
                <span className="sparky-item-name">{taskLabel(item)}</span>
                <span className="sparky-item-where">{item.agent} · {item.computer}{item.state === 'queued' && !wait ? ' · queued' : ''}</span>
                <PullLink pr={open.get(item.taskId)?.pr} />
                {wait && <span className="sparky-builder-wait-line">{wait}</span>}
              </li>
            )
          })}</ul>
        </div>
      )}
      {shown.summary === undefined && shown.groups.length === 0 && running.length === 0 && shown.merged.length === 0 && <p className="sparky-quiet">Nothing runs and nothing waits on you.</p>}
      {shown.groups.map(group => {
        const actions = actionsFor(group.decision)
        return (
          <div key={group.decision} className="sparky-group" data-decision={group.decision}>
            <h3>{group.label} <span className="sparky-count">{group.items.length + group.more}</span></h3>
            {actions.length > 0 && (
              <div className="sparky-group-actions" role="group" aria-label={`${group.label}: every task`}>
                {actions.map(action => {
                  const targets = group.items.flatMap(item => { const task = can(action, item); return task === undefined ? [] : [{ task, item }] })
                  return targets.length < 2 ? null : <button key={action} type="button" className="sparky-action" data-action={action} onClick={() => onAsk({ action, decision: group.decision, targets })}>{ACTION_LABELS[action]} {targets.length}</button>
                })}
              </div>
            )}
            <ul>
              {group.items.map(item => {
                const assigned = item.taskId === undefined ? undefined : open.get(item.taskId)
                const task = current(item)
                const needsReview = actions.includes('approve') && task !== undefined && savedFolderDelivery(task) !== undefined
                return (
                  <li key={item.taskId ?? item.messages?.[0]?.id ?? item.name} className="sparky-item">
                    <div className="sparky-item-title">
                      {item.code !== undefined && <span className="sparky-code">{item.code}</span>}
                      <span className="sparky-item-name">{item.name}</span>
                      {assigned !== undefined && <span className="sparky-item-where">{assigned.agent} · {assigned.computer}</span>}
                      <PullLink pr={item.pr} />
                    </div>
                    <p className="sparky-reason">{item.reason}</p>
                    <div className="sparky-item-actions">
                      {needsReview && onOpenReview !== undefined && <button type="button" className="ghost sparky-action" onClick={() => onOpenReview(task)}>Open review</button>}
                      {actions.map(action => {
                        const task = can(action, item)
                        return task === undefined ? null : <button key={action} type="button" className="ghost sparky-action" data-action={action} onClick={() => onAsk({ action, decision: group.decision, targets: [{ task, item }] })}>{ACTION_LABELS[action]}</button>
                      })}
                    </div>
                  </li>
                )
              })}
              {group.more > 0 && <li className="sparky-more">And {group.more} more on the board.</li>}
            </ul>
          </div>
        )
      })}
      {remaining.length > 0 && <div className="sparky-block"><ul>{remaining.map(item => (
        <li key={item.taskId}><span className="sparky-item-name">{taskLabel(item)}</span><span className="sparky-item-where">{item.reason} · {item.agent} on {item.computer}</span><PullLink pr={item.pr} /></li>
      ))}</ul></div>}
      {(shown.summary !== undefined || shown.merged.length > 0) && (
        <div className="sparky-block" data-block="merged">
          {lines === undefined
            ? <h3>Merged lately <span className="sparky-count">{shown.merged.length}</span></h3>
            : <div>{lines.merged}{lines.recent.length === 0 ? '' : '. Latest: '}{lines.recent.map((item, index) => (
              <span key={item.taskId}>{index > 0 ? ', ' : ''}{taskLabel(item)}{' '}<PullLink pr={item.pr} /></span>
            ))}</div>}
          {lines === undefined && <ul>{shown.merged.slice(0, 3).map(item => <li key={item.taskId}><GitMerge aria-hidden="true" /><span className="sparky-item-name">{taskLabel(item)}</span><PullLink pr={item.pr} /></li>)}</ul>}
        </div>
      )}
      {lines?.computers && <div className="sparky-block">{lines.computers}</div>}
    </section>
  )
}

const NEWS_ICON: Readonly<Record<NewsItem['what'], typeof Check>> = { merged: GitMerge, approved: Check, 'needs-you': CircleAlert, 'review-cancelled': RotateCcw, sparky: Sparkles }

/** What happened since the last message: one line per task. */
export function NewsCard({ items }: { items: readonly NewsItem[] }) {
  return (
    <ul className="sparky-card sparky-news" aria-label="What happened">
      {items.map((item, index) => {
        const Icon = NEWS_ICON[item.what]
        return (
          <li key={`${item.taskId ?? 'sparky'}:${item.what}:${index}`} data-what={item.what}>
            <Icon aria-hidden="true" />
            <span>{item.what === 'sparky' ? item.line : <><b>{taskLabel(item)}</b> {item.line}</>}</span>
          </li>
        )
      })}
    </ul>
  )
}

/** A message's card, or undefined for one Sparky wrote in words. */
export function sparkyCard(message: ChatMessage, props: { tasks: readonly Task[]; groups?: readonly Decision[]; onAsk: (asked: Asked) => void }) {
  const card = message.card
  if (card === undefined) return undefined
  if (card.kind === 'status') return <StatusCard status={card.status} tasks={props.tasks} {...(props.groups === undefined ? {} : { groups: props.groups })} onAsk={props.onAsk} />
  if (card.kind === 'news') return <NewsCard items={card.items} />
  return <p className="sparky-done"><Check aria-hidden="true" />{message.content}</p>
}
