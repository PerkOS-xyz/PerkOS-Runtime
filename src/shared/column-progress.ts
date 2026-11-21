import type { CoreEvent, Project, Task, WorkState } from './contract'
import { mergeTurnWaiting, ownerMergeLine } from './merges'
import type { NeedsYouItem } from './needs-you'
import type { ProjectComputer } from './project-computers'
import { shortNodeName } from './projects-across-nodes'
import { REVIEW_AGAIN } from './review-exits'
import { reviewHold } from './review-limit'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MERGE_STOPPED = 'Merge stopped by the person.'
export const IDLE_AFTER_MS = 3 * MINUTE
export const WORD_AFTER_MS = 20_000

type Computer = Pick<ProjectComputer, 'nodeId' | 'short' | 'local' | 'offline'>

export interface ColumnProgressInput {
  project: Pick<Project, 'reviewLimit' | 'autoRun' | 'merger' | 'review'>
  tasks: readonly Task[]
  states: ReadonlyMap<string, { kind: string; label: string }>
  needsYou: readonly NeedsYouItem[]
}

export interface InProgressInput extends ColumnProgressInput {
  runs: readonly Pick<WorkState, 'taskId' | 'state'>[]
  computers: readonly Computer[]
}

export interface ProgressCell {
  task: Task
  state: 'moving' | 'waiting' | 'you'
  reason: string
}

export interface ProgressDot {
  task: Task
  kind: 'review' | 'merge'
  state: 'running' | 'queued'
}

export interface ProgressGroup extends Computer {
  cells: ProgressCell[]
  dots: ProgressDot[]
}

const rank = { moving: 0, waiting: 1, you: 2 }
const byState = (a: ProgressCell, b: ProgressCell) => rank[a.state] - rank[b.state]

function pendingReview(task: Task) {
  return task.reviews?.find(review => review.id === task.reviewAttempt && (review.state === 'queued' || review.state === 'reviewing'))
}

function mergeRunning(task: Task): boolean {
  return !mergeTurnWaiting(task) && task.reviewNotice !== MERGE_STOPPED && (task.reviewNotice === 'Running merge checks'
    || task.mergeRequest?.state === 'merging' || task.mergeRequest?.state === 'retry')
}

function cellReader({ states, needsYou }: ColumnProgressInput) {
  const reasons = new Map(needsYou.map(item => [item.taskId, item.reason]))
  return (task: Task, moving: boolean, fallback: string): ProgressCell => {
    const card = states.get(task.id)
    const reason = reasons.get(task.id)
    return {
      task,
      state: card?.kind === 'attention' || card?.kind === 'stopped' || reason !== undefined ? 'you' : moving ? 'moving' : 'waiting',
      reason: reason ?? card?.label ?? fallback,
    }
  }
}

export function inProgressLine(input: InProgressInput): ProgressGroup[] {
  const { project, tasks, states, runs, computers } = input
  const here = computers.find(computer => computer.local)?.nodeId
  const groups = new Map<string, ProgressGroup>(computers.map(computer => [
    computer.nodeId, { ...computer, cells: [], dots: [] },
  ]))
  const active = new Set(runs.filter(run => run.state === 'working').map(run => run.taskId))
  const movingTasks = new Set<string>()
  const cell = cellReader(input)

  function groupFor(nodeId: string, name: string): ProgressGroup {
    let group = groups.get(nodeId)
    if (!group) {
      group = { nodeId, short: shortNodeName(name), local: false, offline: true, cells: [], dots: [] }
      groups.set(nodeId, group)
    }
    return group
  }

  for (const task of tasks) {
    const owner = task.ownerNode ?? here
    if (task.status === 'In progress' && owner !== undefined) {
      const moving = active.has(task.id) || task.dispatchState === 'working' || states.get(task.id)?.kind === 'merging'
      if (moving) movingTasks.add(task.id)
      groupFor(owner, task.ownerName ?? owner).cells.push(cell(task, moving, moving ? 'Working' : 'Waiting'))
    }
  }
  for (const task of tasks) {
    if (task.status !== 'Review') continue
    const review = pendingReview(task)
    if (review?.nodeId !== undefined) {
      groupFor(review.nodeId, review.nodeName ?? review.nodeId)
        .dots.push({ task, kind: 'review', state: review.state === 'reviewing' ? 'running' : 'queued' })
    }
    if (task.dispatchState !== 'awaiting_merge' || task.reviewNotice === MERGE_STOPPED) continue
    const merge = cell(task, mergeRunning(task), 'Waiting to merge')
    if (merge.state === 'you') continue
    const onOwner = ownerMergeLine(project, task) !== undefined
    const nodeId = onOwner ? task.ownerNode : project.merger?.nodeId
    if (nodeId !== undefined) {
      groupFor(nodeId, onOwner ? task.ownerName ?? nodeId : nodeId)
        .dots.push({ task, kind: 'merge', state: merge.state === 'moving' ? 'running' : 'queued' })
    }
  }
  for (const group of groups.values()) {
    group.cells.sort((a, b) => Number(movingTasks.has(b.task.id)) - Number(movingTasks.has(a.task.id)))
  }
  return [...groups.values()]
}

/** Null records a busy or offline computer, so its next empty observation starts a fresh interval. */
export type IdleTimes = ReadonlyMap<string, number | null>

function empty(group: ProgressGroup): boolean {
  return !group.offline && group.cells.length === 0 && group.dots.length === 0
}

export function idleSince(previous: IdleTimes, groups: readonly ProgressGroup[], tasks: readonly Task[], now: number): IdleTimes {
  const here = groups.find(group => group.local)?.nodeId
  const latest = new Map<string, number>()
  function remember(nodeId: string | undefined, at: number | undefined) {
    if (nodeId !== undefined && at !== undefined) latest.set(nodeId, Math.max(at, latest.get(nodeId) ?? -Infinity))
  }
  for (const task of tasks) {
    if (task.status === 'Review' || task.status === 'Done') remember(task.ownerNode ?? here, task.statusAt)
    for (const review of task.reviews ?? []) remember(review.nodeId, review.finishedAt)
  }
  return new Map<string, number | null>(groups.map(group => {
    if (!empty(group)) return [group.nodeId, null]
    const before = previous.get(group.nodeId)
    return [group.nodeId, before === undefined ? latest.get(group.nodeId) ?? now : before ?? now]
  }))
}

export function isIdle(group: ProgressGroup, times: IdleTimes, now: number): boolean {
  const since = times.get(group.nodeId)
  return empty(group) && since != null && now - since >= IDLE_AFTER_MS
}

export function reviewLine(input: ColumnProgressInput) {
  const { project, tasks } = input
  const hold = reviewHold(project, tasks)
  const { inReview, limit, awaitingMerge, mergeLimit } = hold
  const review: ProgressCell[] = []
  const merge: ProgressCell[] = []
  const cell = cellReader(input)
  for (const task of tasks) {
    if (task.status !== 'Review') continue
    if (task.dispatchState === 'awaiting_merge') {
      const moving = mergeRunning(task)
      merge.push(cell(task, moving, moving ? 'Merging' : 'Waiting to merge'))
    } else {
      const moving = task.reviewNotice !== REVIEW_AGAIN && pendingReview(task)?.state === 'reviewing'
      review.push(cell(task, moving, moving ? 'Reviewing' : 'Waiting for a reviewer'))
    }
  }
  review.sort(byState)
  merge.sort(byState)
  const held = project.autoRun === true && hold.held
  const why: 'review' | 'merge' | undefined = held ? (inReview >= limit ? 'review' : 'merge') : undefined
  return {
    ...hold, held, why, review, merge,
    room: Math.max(0, limit - inReview),
    over: limit > 0 ? review.slice(limit) : [],
    oneLeft: limit > 0 && inReview === limit - 1,
    caption: limit > 0 ? `REVIEW ${inReview}/${limit} · MERGE ${awaitingMerge}/${mergeLimit}` : `REVIEW ${inReview} · MERGE ${awaitingMerge}`,
  }
}

function finishedReviews(tasks: readonly Task[], now: number) {
  const computers = new Map<string, { nodeId: string; name: string; count: number }>()
  for (const task of tasks) {
    for (const review of task.reviews ?? []) {
      const { nodeId, nodeName, finishedAt } = review
      if (finishedAt === undefined || finishedAt < now - HOUR || finishedAt > now) continue
      const computer = computers.get(nodeId)
      if (computer) computer.count++
      else computers.set(nodeId, { nodeId, name: nodeName, count: 1 })
    }
  }
  return [...computers.values()]
}

function oldestCard(tasks: readonly Task[], status: Column): Task | undefined {
  let oldest: Task | undefined
  for (const task of tasks) {
    if (task.status === status && task.statusAt !== undefined
      && (oldest?.statusAt === undefined || task.statusAt < oldest.statusAt)) oldest = task
  }
  return oldest
}

export function inProgressDetails(input: InProgressInput, now: number, groups = inProgressLine(input)) {
  const held = input.project.autoRun === true && reviewHold(input.project, input.tasks).held
  const waitingByComputer = groups.map(group => group.cells.find(cell => cell.state === 'waiting')?.task)
  return {
    computers: groups.map((group, index) => {
      const waiting = waitingByComputer.find((task, other) => other !== index && task !== undefined)
      const idleReason = !empty(group) ? undefined : held ? 'New tasks do not start while Review is at its limit'
        : waiting ? `${waiting.code ?? waiting.name} waits on its own computer: a task runs where its agent is`
          : 'Nothing ready for it in Backlog'
      return { ...group, cells: group.cells.map(cell => ({ ...cell, age: cardAge(cell.task, now) })), idleReason }
    }),
    reviews: finishedReviews(input.tasks, now),
    oldest: oldestCard(input.tasks, 'In progress'),
  }
}

export function reviewDetails(input: ColumnProgressInput, now: number, line = reviewLine(input)) {
  const { review, merge } = line
  return {
    groups: [
      { label: 'Needs you', cards: [...review, ...merge].filter(cell => cell.state === 'you') },
      { label: 'Being reviewed', cards: review.filter(cell => cell.state === 'moving') },
      { label: 'Waiting for a reviewer', cards: review.filter(cell => cell.state === 'waiting') },
      { label: 'Merging', cards: merge.filter(cell => cell.state === 'moving') },
      { label: 'Waiting to merge', cards: merge.filter(cell => cell.state === 'waiting') },
    ],
    freePlaces: line.room,
    reviews: finishedReviews(input.tasks, now),
    oldest: oldestCard(input.tasks, 'Review'),
  }
}

const moveKinds = { started: 'started', finished: 'toReview', 'sent-back': 'back', done: 'done' } as const
type Milestone = keyof typeof moveKinds
type Column = 'In progress' | 'Review'
type Move = { taskId: string; milestone: Milestone; at: number }
type MoveCounts = Record<(typeof moveKinds)[Milestone], { moves: number; tasks: number }>

function isMove(milestone: string): milestone is Milestone {
  return Object.hasOwn(moveKinds, milestone)
}

export class MoveLog {
  private moves: Move[] = []
  private latest: Partial<Record<Column, number>> = {}
  private cutoff = -Infinity

  constructor(private readonly projectId: string) {}

  add(event: CoreEvent): void {
    while (event.type === 'node/event') event = event.event
    if (event.type !== 'task/milestone' || event.projectId !== this.projectId
      || event.taskId === undefined || !isMove(event.milestone)) return
    const { taskId, milestone, at } = event
    this.prune(at)
    this.record(taskId, milestone, at)
    if (milestone === 'started' || milestone === 'finished') this.touch('In progress', at)
    if (milestone !== 'started') this.touch('Review', at)
  }

  seed(tasks: readonly Task[], now: number): void {
    this.prune(now)
    for (const task of tasks) {
      if (task.projectId !== this.projectId) continue
      const { id, status, statusAt, reviews = [] } = task
      if (status === 'In progress' || status === 'Review' || status === 'Done') this.touch('In progress', statusAt)
      if (status === 'Review' || status === 'Done') this.touch('Review', statusAt)
      if (status === 'In progress') this.record(id, 'started', statusAt)
      if (status === 'Review' && statusAt !== undefined && !reviews.some(review => review.createdAt > statusAt)) {
        this.record(id, 'finished', statusAt)
      }
      if (status === 'Done') {
        const at = statusAt ?? task.mergeRequest?.mergedAt
        this.record(id, 'done', at)
        this.touch('Review', at)
      }
      for (const review of reviews) {
        this.record(id, 'finished', review.createdAt)
        this.touch('Review', review.createdAt)
        if (review.state === 'sent back') {
          this.record(id, 'sent-back', review.finishedAt)
          this.touch('Review', review.finishedAt)
        }
      }
    }
  }

  counts(now: number): MoveCounts {
    this.prune(now)
    const result: MoveCounts = {
      started: { moves: 0, tasks: 0 }, toReview: { moves: 0, tasks: 0 },
      back: { moves: 0, tasks: 0 }, done: { moves: 0, tasks: 0 },
    }
    const seen = new Map<Milestone, Set<string>>()
    for (const { milestone, taskId, at } of this.moves) {
      if (at < now - HOUR || at > now) continue
      const count = result[moveKinds[milestone]]
      count.moves++
      let tasks = seen.get(milestone)
      if (tasks === undefined) seen.set(milestone, tasks = new Set())
      tasks.add(taskId)
      count.tasks = tasks.size
    }
    return result
  }

  still(column: Column, now: number, typicalMs?: number): boolean {
    const at = this.latest[column]
    const wait = typicalMs === undefined ? 45 * MINUTE : Math.max(30 * MINUTE, 2 * typicalMs)
    return at !== undefined && now - at >= wait
  }

  minutesStill(column: Column, now: number): number {
    return Math.max(0, Math.floor((now - (this.latest[column] ?? now)) / MINUTE))
  }

  private touch(column: Column, at: number | undefined) {
    if (at !== undefined) this.latest[column] = Math.max(this.latest[column] ?? -Infinity, at)
  }

  private prune(now: number) {
    const cutoff = now - HOUR
    if (cutoff <= this.cutoff) return
    this.cutoff = cutoff
    // Keep the deduplication margin so a replay cannot revive an expired move.
    this.moves = this.moves.filter(move => move.at >= cutoff - MINUTE)
  }

  private record(taskId: string, milestone: Milestone, at: number | undefined) {
    if (at === undefined || at < this.cutoff - MINUTE) return
    if (this.moves.some(move => move.taskId === taskId && move.milestone === milestone && Math.abs(move.at - at) < MINUTE)) return
    this.moves.push({ taskId, milestone, at })
  }
}

export function settledWord(since: number | null | undefined, now: number): boolean {
  return since != null && now - since >= WORD_AFTER_MS
}

function countCells(cells: readonly ProgressCell[], state: ProgressCell['state']): number {
  return cells.filter(cell => cell.state === state).length
}

export function inProgressLabel(groups: readonly ProgressGroup[], times: IdleTimes, now: number): string {
  const computers = groups.map(group => {
    const counts = `${countCells(group.cells, 'moving')} working, ${countCells(group.cells, 'waiting')} waiting, ${countCells(group.cells, 'you')} waiting for you`
    const dots = group.dots.length ? `, ${group.dots.filter(dot => dot.state === 'running').length} reviewing or merging, ${group.dots.filter(dot => dot.state === 'queued').length} queued for review or merge` : ''
    const status = group.offline ? ', offline' : isIdle(group, times, now) ? ', idle' : ''
    return `${group.short} has ${counts}${dots}${status}`
  })
  return computers.length ? `In progress across the project. ${computers.join('. ')}.` : 'In progress, no computers.'
}

export function reviewLabel(line: ReturnType<typeof reviewLine>): string {
  const places = line.limit > 0 ? `${line.inReview} of ${line.limit} places taken` : `${line.inReview} cards`
  const held = line.why === 'review' ? ', new tasks wait' : ''
  const moving = countCells(line.review, 'moving')
  const merge = line.mergeLimit > 0 ? `${line.awaitingMerge} of ${line.mergeLimit}` : String(line.awaitingMerge)
  return `Review, ${places}${held}. ${moving || 'None'} being reviewed, ${countCells(line.review, 'waiting')} waiting for a reviewer, ${countCells(line.review, 'you')} waiting for you. Merge, ${merge}${line.why === 'merge' ? ', new tasks wait' : ''}.`
}

function cardAge(task: Task, now: number): string {
  const seconds = Math.floor(Math.max(0, now - (task.statusAt ?? task.updatedAt)) / 1000)
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m`
    : seconds < 86400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86400)}d`
}

export function cellTitle({ task, reason }: ProgressCell, now: number): string {
  return `${task.code ? task.code + ' ' : ''}${task.name} · ${reason} · ${cardAge(task, now)}`
}
