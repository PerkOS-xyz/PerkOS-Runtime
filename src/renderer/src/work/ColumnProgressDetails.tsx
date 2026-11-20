import { useId, useLayoutEffect, useRef } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { X } from 'lucide-react'
import {
  inProgressDetails, reviewDetails,
} from '../../../shared/column-progress'
import type { ColumnProgressInput, InProgressInput, ProgressCell } from '../../../shared/column-progress'
import type { Task, WorkState } from '../../../shared/contract'
import { ColumnProgress } from './ColumnProgress'
import type { Crew } from './crews'
import { useFreeAgents } from './useFreeAgents'

type Line = ComponentProps<typeof ColumnProgress>
type WorkLine = Extract<Line, { column: 'In progress' }>
type ReviewLine = Extract<Line, { column: 'Review' }>
type WorkInput = InProgressInput & { runs: readonly Pick<WorkState, 'taskId' | 'state' | 'agentId'>[] }
type PanelProps = {
  open: boolean
  onToggle: (open: boolean) => void
  onOpenTask: (task: Task) => void
}

function ProgressPanel({ line, open, onToggle, children }: Pick<PanelProps, 'open' | 'onToggle'> & {
  line: Line
  children: (close: () => void) => ReactNode
}) {
  const id = useId()
  const anchor = `--column-progress-${id.replace(/[^a-zA-Z0-9-]/g, '')}`
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const native = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function'
  const close = () => {
    panel.current?.hidePopover?.()
    onToggle(false)
    trigger.current?.focus()
  }
  useLayoutEffect(() => {
    if (open) {
      panel.current?.showPopover?.()
      closeButton.current?.focus()
    } else panel.current?.hidePopover?.()
  }, [open])
  return <>
    <ColumnProgress {...line} trigger={{ ref: trigger, style: { anchorName: anchor }, 'aria-controls': id,
      'aria-expanded': open, 'aria-haspopup': 'dialog', onClick: () => open ? close() : onToggle(true) }} />
    <section id={id} ref={panel} role={open ? 'dialog' : undefined} aria-labelledby={id + '-title'} popover={native ? 'auto' : undefined}
      className="project-settings column-progress-details" style={{ positionAnchor: anchor }}
      data-fallback={open && !native || undefined} hidden={!open}
      onToggle={event => { if (open && event.newState === 'closed') close() }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        close()
      }}>
      {open && <>
        <div className="project-settings-heading">
          <strong id={id + '-title'}>{line.column} details</strong>
          <button type="button" ref={closeButton} className="ghost" aria-label="Close details" onClick={close}><X size={14} aria-hidden="true" /></button>
        </div>
        {children(close)}
      </>}
    </section>
  </>
}

function CardList({ cards }: { cards: readonly (ProgressCell & { age?: string })[] }) {
  return <ul>{cards.map(({ task, reason, age }) =>
    <li key={task.id}>{task.code && task.code + ' '}{task.name} · {reason}{age && ` · ${age}`}</li>)}</ul>
}

function RecentReviews({ reviews }: { reviews: ReturnType<typeof reviewDetails>['reviews'] }) {
  return <section><h3>Reviews finished in the last hour</h3>
    {reviews.length ? <ul>{reviews.map(({ nodeId, name, count }) => <li key={nodeId}>{name} · {count}</li>)}</ul> : <p>None</p>}
  </section>
}

function DetailsActions({ oldest, onOpenTask, children }: Pick<PanelProps, 'onOpenTask'> & {
  oldest: Task | undefined
  children: ReactNode
}) {
  return <footer>
    <button type="button" className="ghost" disabled={!oldest} onClick={() => { if (oldest) onOpenTask(oldest) }}>Open the oldest</button>
    {children}
  </footer>
}

export function InProgressPanel({ input, crews, projectTasks, line, onOpenNodes, ...panel }: PanelProps & {
  input: WorkInput
  crews: readonly Crew[]
  projectTasks: readonly Task[]
  line: WorkLine
  onOpenNodes?: () => void
}) {
  return <ProgressPanel {...panel} line={line}>{close =>
    <InProgressContent input={input} crews={crews} projectTasks={projectTasks} line={line}
      onOpenTask={task => { close(); panel.onOpenTask(task) }}
      onOpenNodes={onOpenNodes && (() => { close(); onOpenNodes() })} />
  }</ProgressPanel>
}

function InProgressContent({ input, crews, projectTasks, line, onOpenTask, onOpenNodes }: {
  input: WorkInput
  crews: readonly Crew[]
  projectTasks: readonly Task[]
  line: WorkLine
  onOpenTask: (task: Task) => void
  onOpenNodes?: () => void
}) {
  const { now } = line.clock
  const details = inProgressDetails(input, now, line.groups)
  const free = useFreeAgents(projectTasks, crews, input.runs)
  const active = details.computers.filter(computer => computer.cells.length > 0).length
  const cards = details.computers.reduce((total, computer) => total + computer.cells.length, 0)
  return <>
    <p>{cards === 0 ? 'No cards are in progress.' : `${cards} ${cards === 1 ? 'card' : 'cards'} in progress across ${active} ${active === 1 ? 'computer' : 'computers'}.`}</p>
    <ColumnProgress {...line} onPoint={undefined} />
    {details.computers.map(computer => {
      const count = free.get(computer.nodeId) ?? 0
      return <section key={computer.nodeId}>
        <h3>{computer.short}</h3>
        <p>{computer.offline ? 'Offline · ' : ''}{count} free {count === 1 ? 'agent' : 'agents'}</p>
        {computer.cells.length > 0 && <CardList cards={computer.cells} />}
        {computer.idleReason && <p>{computer.idleReason}</p>}
        {computer.dots.length > 0 && <><h4>Also running here</h4>
          <ul>{computer.dots.map(({ task, kind, state }) =>
            <li key={task.id + kind}>{task.code && task.code + ' '}{task.name} · {kind === 'merge'
              ? state === 'running' ? 'Merging' : 'Waiting to merge'
              : state === 'running' ? 'Reviewing' : 'Waiting for review'}</li>)}</ul></>}
      </section>
    })}
    <RecentReviews reviews={details.reviews} />
    <DetailsActions oldest={details.oldest} onOpenTask={onOpenTask}>
      <button type="button" className="ghost" disabled={!onOpenNodes} onClick={onOpenNodes}>Open Nodes</button>
    </DetailsActions>
  </>
}

export function ReviewPanel({ input, line, onChangeLimit, ...panel }: PanelProps & {
  input: ColumnProgressInput
  line: ReviewLine
  onChangeLimit: () => void
}) {
  return <ProgressPanel {...panel} line={line}>{close => {
    const { review, clock: { now, holdSince } } = line
    const details = reviewDetails(input, now, review)
    const places = review.limit > 0 ? `${review.inReview} of ${review.limit} places taken` : `${review.inReview} in review`
    const since = holdSince === undefined ? '' : `, since ${new Date(holdSince).toLocaleTimeString([], {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })}`
    const wait = review.held ? `: new tasks wait${since}` : ''
    const needsYou = details.groups[0]!.cards.length
    const reviewing = details.groups[1]!.cards.length
    return <>
      <p>{places}{wait}. {needsYou} {needsYou === 1 ? 'waits' : 'wait'} for you and {reviewing === 0
        ? 'none is' : reviewing === 1 ? '1 is' : `${reviewing} are`} being reviewed now.</p>
      {details.groups.map(({ label, cards }) => <section key={label}>
        <h3>{label} · {cards.length}</h3>
        {cards.length > 0 && <CardList cards={cards} />}
      </section>)}
      <p>{review.limit > 0 ? `${details.freePlaces} free ${details.freePlaces === 1 ? 'place' : 'places'}` : 'Review limit is off'}</p>
      <RecentReviews reviews={details.reviews} />
      <DetailsActions oldest={details.oldest} onOpenTask={task => { close(); panel.onOpenTask(task) }}>
        <button type="button" className="ghost" onClick={() => { close(); onChangeLimit() }}>Change the limit</button>
      </DetailsActions>
    </>
  }}</ProgressPanel>
}
