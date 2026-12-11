import type { ReactNode } from 'react'
import type { NodeView, Project, Task, WorkState } from '../../../shared/contract'
import { needsYou } from '../../../shared/needs-you'
import { REVIEW_AGAIN } from '../../../shared/review-exits'
import { pullNumber } from '../../../shared/proof'
import { ownerMergeLine } from '../../../shared/merges'
import { NO_ACCESS_BUILDER, NO_BUILDER } from '../../../shared/setup'
import { agentOf, crewOf, type Crew } from './crews'

export const BUILDER_WAIT_STATE = { kind: 'waiting', label: 'Waiting' } as const

const pillLabels = {
  ready: 'Ready', done: 'Done', working: 'Working', queued: 'Queued', waiting: 'Waiting',
  reviewing: 'Reviewing', merging: 'Merging', attention: 'Needs you', stopped: 'Stopped',
} as const

export type BoardOwnerLink = Pick<NodeView, 'id' | 'name' | 'state' | 'permissionEnded' | 'lastSeenAt'>

export function buildConnectionWait(task: Pick<Task, 'status' | 'dispatchState'>, crew: Crew | undefined,
  link: BoardOwnerLink | undefined): 'offline' | 'permission-ended' | undefined {
  if (crew?.local === true || task.status === 'Done'
    || (task.dispatchState !== 'working' && task.dispatchState !== 'queued'
      && (task.status !== 'In progress' || task.dispatchState === 'failed' || task.dispatchState === 'held'))) return
  if (link !== undefined) {
    if (link.state === 'offline') return 'offline'
    if (link.permissionEnded !== undefined) return 'permission-ended'
  } else {
    if (crew?.offline === true) return 'offline'
    if (crew?.permissionEnded !== undefined) return 'permission-ended'
  }
}

/** Shared state vocabulary for cards and column counts. */
export function compactTaskState(project: Pick<Project, 'id' | 'review' | 'selfRepair' | 'merger'>, task: Task, crews: Crew[], run?: Pick<WorkState, 'state'>, blockers: Pick<Task, 'code' | 'name'>[] = [], attention?: boolean, today?: number, ownerLink?: BoardOwnerLink): { kind: keyof typeof pillLabels; label: string } {
  const pr = task.pr ?? task.mergeRequest?.pr
  if (task.status === 'Done') {
    const merged = pr && !task.reviewClosed && task.completion?.kind !== 'closed-without-merge'
    return { kind: 'done', label: merged ? `merged PR #${pullNumber(pr)}` : 'done' }
  }
  attention ??= needsYou(project, [task], [], { waitingIds: new Set(blockers.length ? [task.id] : []), activeIds: new Set(run ? [task.id] : []), repairsToday: today }).length > 0
  if (task.dispatchState === 'failed') return { kind: 'stopped', label: 'stopped' }
  if (attention) return { kind: 'attention', label: 'needs you' }
  if (task.reviewClosed) return { kind: 'done', label: 'done' }
  if (task.mergeRequest?.state === 'merged' || /^(Merged|Already merged)/.test(task.reviewNotice ?? '')) return { kind: 'done', label: pr ? `merged PR #${pullNumber(pr)}` : 'merged' }
  const ownerMerge = ownerMergeLine(project, task)
  if (ownerMerge !== undefined) return { kind: 'merging', label: ownerMerge }
  const merge = task.mergeRequest?.state
  const owner = crewOf(crews, task)
  const connection = buildConnectionWait(task, owner, ownerLink)
  if (connection !== undefined) {
    return { kind: 'waiting', label: connection === 'offline' ? 'Computer offline' : 'Link permission ended' }
  }
  if (run === undefined && task.connectionRetry?.at != null) return { kind: 'queued', label: 'queued' }
  if (run || task.dispatchState === 'working' || task.dispatchState === 'queued') {
    const queued = (run?.state ?? task.dispatchState) === 'queued'
    const agent = (agentOf(crews, task)?.name ?? task.agentName ?? 'Agent').match(/^\S+(?:\s+\d+)?/)?.[0] ?? 'Agent'
    const computer = owner?.short ?? task.ownerName ?? 'This computer'
    return { kind: queued ? 'queued' : 'working', label: queued ? `queued · ${agent}` : `${agent} · ${computer}` }
  }
  if (blockers.length) return { kind: 'waiting', label: `Waiting for ${blockers[0]!.code ?? blockers[0]!.name}${blockers.length > 1 ? ` +${blockers.length - 1}` : ''}` }
  if (task.dispatchState === 'prerequisite_wait') return { kind: 'waiting', label: 'Waiting for a prerequisite' }
  const notice = task.waitNotice
  if (task.status === 'Backlog' && task.dispatchState === undefined && notice !== undefined &&
    (notice.startsWith('Waits: every builder slot is taken (') || notice.startsWith('Waiting for a builder. ')
      || notice === 'Waiting for a builder with a ready model.' || notice === NO_ACCESS_BUILDER || notice === NO_BUILDER)) {
    return BUILDER_WAIT_STATE
  }
  if (task.status === 'Review') {
    if (task.reviewNotice === REVIEW_AGAIN) return { kind: 'reviewing', label: 'review queued' }
    const pending = task.reviews?.find(review => review.id === task.reviewAttempt && ['queued', 'reviewing'].includes(review.state))
    if (pending) return { kind: 'reviewing', label: pending.state === 'queued' ? 'review queued' : 'reviewing' }
    if (merge === 'merging' || merge === 'retry' || task.dispatchState === 'awaiting_merge') return { kind: 'merging', label: 'merging' }
    return { kind: 'waiting', label: 'Waiting for a reviewer' }
  }
  return { kind: task.status === 'In progress' ? 'queued' : 'ready', label: task.status === 'In progress' ? 'queued' : 'ready' }
}

export function TaskStatePill({ state }: { state: ReturnType<typeof compactTaskState> }) {
  return <span className="board-state-pill" data-state={state.kind}>
    <i aria-hidden="true" />
    {state.kind === 'waiting' ? state.label : pillLabels[state.kind]}
  </span>
}

export function WorkingDot() {
  return <span className="board-working-dot" role="img" aria-label="Running now" title="Running now" />
}

/** The full card made shorter: one-line title, the stage bar, one status line and the footer, all built by the board. */
export function CompactTask({ task, needsYou, lit, running, waitingForBuilder, steps, status, foot, onOpen }: { task: Task; needsYou: boolean; lit: boolean; running: boolean; waitingForBuilder: boolean; steps: ReactNode; status: ReactNode; foot: ReactNode; onOpen: () => void }) {
  const title = task.code ? `${task.code} ${task.name}` : task.name
  const titleLine = <span className="board-card-name compact-title" title={title}>{running && <WorkingDot />}{title}</span>
  return <div role="button" tabIndex={0} className="board-card board-compact-task" data-needs-you={needsYou} data-lit={lit || undefined} onClick={onOpen} onKeyDown={event => {
    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onOpen(); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const rows = Array.from(event.currentTarget.closest('ul')!.querySelectorAll<HTMLElement>('.board-compact-task'))
    const next = rows[rows.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]
    event.preventDefault()
    next?.focus()
  }}>
    {waitingForBuilder ? <div className="board-card-heading">{titleLine}<TaskStatePill state={BUILDER_WAIT_STATE} /></div> : titleLine}
    {steps}
    {status}
    {foot}
  </div>
}
