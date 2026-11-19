/**
 * The statistics table: one row per metric, one column per project or per computer, and a Combined column.
 *
 * Each metric has exactly one source, so combining computers never counts a thing twice:
 * - review outcomes come from the shared review records, which every computer of a project holds (a record id counts once);
 * - work, timings and merges come from each computer's own journal, which only that computer writes.
 *
 * Every function here is pure: the main process reads the files and the board, and this module only counts.
 */

import { distinctDone } from './recap'
import type { ReviewRecord } from './contract'
import type { ActivityStats } from './activity-stats'
import { REVIEW_REASON_LABELS } from './review-reasons'
import type { RepairStep } from './self-repair'

/** The journal events a step can come from. */
export type StatStepName =
  | 'task.created' | 'task.started' | 'task.run_finished' | 'task.approved' | 'task.finished' | 'task.done' | 'task.sent_back' | 'task.pr_merged'
  | 'merge.ready' | 'merge.merging' | 'merge.blocked' | 'merge.merged'
  | 'review.started' | 'review.verdict' | 'review.failed' | 'review.resumed' | 'review.not_started' | 'review.cancelled' | 'check.abandoned' | 'check.finished' | 'check.waiting' | 'check.started'
  | 'scheduler.held' | 'scheduler.released'

/** A task that reached Done, from the history of its status in the shared records; only ids, a code and a name. */
export interface StatDone {
  taskId: string
  projectId: string
  /** When the task first went to Done in the range, in milliseconds. */
  at: number
  code?: string
  name: string
  ownerNode?: string
}

/** How long new work waited for room in Review in one project, from the journal's held and released lines. */
export interface StatHeld {
  projectId: string
  ms: number
  limit: number
}

/** One journal line, reduced to what the table needs. */
export interface StatStep {
  limit?: number
  /** Milliseconds since the epoch. */
  at: number
  step: StatStepName
  taskId: string
  projectId: string
  agentId?: string
  reviewId?: string
  /** False when a check started immediately. */
  waited?: boolean
  /** `data.durationMs` of a run, a check, or a wait for a check. */
  ms?: number
  /** Who set the step going, as the journal writes it. */
  by?: string
  /** A merge.merged line the app wrote after its own merge ("Merged by ..."); decided where the line is read. */
  app?: boolean
  /** `data.mergedAt` of a task.pr_merged line, in milliseconds. */
  mergedAt?: number
}

/** A review record without its note and prompt. */
export interface StatReview {
  id: string
  projectId: string
  taskId: string
  round: number
  agentId: string
  nodeId: string
  state: ReviewRecord['state']
  reasons?: string[]
  /** A failed record whose note says the reviewer ran out of time; decided where the note is read. */
  timedOut: boolean
  cause?: string
  createdAt: number
  startedAt?: number
  starts?: number[]
  finishedAt?: number
}

/** What the board says now of a task a record names. A task the board no longer has is missing from the list. */
export interface StatTaskState {
  taskId: string
  status: string
  dispatchState?: string
  ownerNode?: string
  /** The task's short code, such as TASK-117. */
  code?: string
}

/** One computer's answer. */
export interface StatFacts {
  nodeId: string
  nodeName: string
  from: number
  to: number
  /** `review` says who reviews the project's work, for the self-repair score. */
  projects: Array<{ id: string; name: string; review?: string }>
  agents: Array<{ id: string; name: string }>
  steps: StatStep[]
  reviews: StatReview[]
  tasks: StatTaskState[]
  /** The lines the self-repair score reads (`src/shared/self-repair.ts`), in the range. Missing from an older computer. */
  repairs?: RepairStep[]
  activity?: ActivityStats
  /** Tasks that went to Done in the range and are still Done, from the shared status history; each id once. */
  done?: StatDone[]
  /** How long new work waited for room in Review, per project, from this computer's journal. */
  held?: StatHeld[]
  /** The first day this computer's journal holds data, as UTC midnight in milliseconds. */
  journalFrom?: number
  /** How long this computer took to read its journal for this answer, in milliseconds. */
  readMs?: number
  /** How long the biggest journal file read for this answer took, in milliseconds; 0 when every file was already kept. */
  dayMs?: number
  /** The longest time a whole day's file took to read from its first byte, in milliseconds. */
  coldDayMs?: number
}

export interface StatSpread { median: number; p90: number; n: number }
export type StatCell = number | StatSpread | null
export interface StatColumn { id: string; name: string }
export interface StatRow {
  metric: string
  label: string
  /** `count` holds numbers, `ms` a number of milliseconds, `spread` a median and p90 in milliseconds or null. */
  kind: 'count' | 'ms' | 'spread'
  values: Record<string, StatCell>
  combined: StatCell
  /** Sample counts for rows that sum durations. */
  n?: { values: Record<string, number>; combined: number }
}
export interface StatAgent { id: string; name: string; busyMs: number; share: number }
export interface StatsTable { columns: StatColumn[]; rows: StatRow[]; agents: StatAgent[] }
export interface StatsOptions { by: 'project' | 'computer'; projectId?: string; now?: number }

const VERDICTS = new Set<StatReview['state']>(['approved', 'sent back', 'asked the person'])

/** @returns the lower middle value, as the board's typical time; null when there are none. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]!
}

/** @returns the nearest-rank 90th percentile; null when there are none. */
export function p90(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)]!
}

/** One thing to count or time, and where it belongs. */
interface Sample { project: string; node: string; v: number; key?: string }
interface Line { step: StatStep; node: string }

const when = (record: StatReview): number => record.finishedAt ?? record.createdAt
const verdictOrder = (a: StatReview, b: StatReview): number => when(a) - when(b) || a.round - b.round

/** @returns every record once by id, preferring a finished copy and its categories when available. */
export function mergedRecords(facts: readonly StatFacts[]): StatReview[] {
  const byId = new Map<string, StatReview>()
  for (const fact of facts) for (const record of fact.reviews) {
    const kept = byId.get(record.id)
    if (kept === undefined || (kept.finishedAt === undefined && record.finishedAt !== undefined)
      || (kept.finishedAt === record.finishedAt && kept.state === record.state && !kept.reasons?.length && record.reasons?.length)) {
      byId.set(record.id, record)
    }
  }
  return [...byId.values()]
}

/** What the table knows of one task's merge. */
interface MergeInfo { at: number; node: string; project: string; app: boolean }

/** @param all - every journal line, oldest first. @returns each merged task once: where its merge line was written, and whether the app merged it. */
function taskMerges(all: readonly Line[]): Map<string, MergeInfo> {
  const mergeStates = new Set<StatStepName>(['merge.ready', 'merge.merging', 'merge.blocked', 'merge.merged'])
  const merged = new Map<string, MergeInfo>()
  const tasksWithMerge = new Set<string>()
  for (const item of all) if (item.step.step === 'task.pr_merged' || item.step.step === 'merge.merged') tasksWithMerge.add(item.step.taskId)
  for (const taskId of tasksWithMerge) {
    const mine = all.filter(item => item.step.taskId === taskId)
    const states = mine.filter(item => mergeStates.has(item.step.step))
    let app = false
    states.forEach((item, index) => {
      if (item.step.step === 'merge.merged' && (item.step.app === true || states[index - 1]?.step.step === 'merge.merging')) app = true
    })
    const pr = mine.find(item => item.step.step === 'task.pr_merged')
    const mergedLine = mine.find(item => item.step.step === 'merge.merged')
    const mergedAt = pr?.step.mergedAt
    if (!app && mergedAt !== undefined) {
      states.forEach((item, index) => {
        if (item.step.step === 'merge.merging' && mergedAt >= item.step.at && mergedAt < (states[index + 1]?.step.at ?? Infinity)) app = true
      })
    }
    const source = mergedLine ?? pr!
    merged.set(taskId, { at: source.step.at, node: source.node, project: source.step.projectId, app })
  }
  return merged
}

/**
 * @param facts - the answers of the computers, each one this computer's own.
 * @param options - `by` picks the columns; `projectId` keeps one project; `now` is the clock, for the share of busy time.
 * @returns the table.
 */
export function statsTable(facts: readonly StatFacts[], options: StatsOptions): StatsTable {
  const from = facts[0]?.from ?? 0
  const to = facts[0]?.to ?? 0
  const now = options.now ?? Date.now()
  const inRange = (at: number): boolean => at >= from && at <= to
  const keep = (projectId: string): boolean => options.projectId === undefined || projectId === options.projectId

  const projectNames = new Map<string, string>()
  const agentNames = new Map<string, string>()
  for (const fact of facts) {
    for (const project of fact.projects) if (!projectNames.has(project.id)) projectNames.set(project.id, project.name)
    for (const agent of fact.agents) if (!agentNames.has(agent.id)) agentNames.set(agent.id, agent.name)
  }
  const columns: StatColumn[] = options.by === 'project'
    ? [...projectNames].filter(([id]) => keep(id)).map(([id, name]) => ({ id, name }))
    : facts.map(fact => ({ id: fact.nodeId, name: fact.nodeName }))
  const columnOf = (sample: Sample): string => options.by === 'project' ? sample.project : sample.node

  const rows: StatRow[] = []
  const countRow = (metric: string, label: string, samples: Sample[], kind: 'count' | 'ms' = 'count'): void => {
    const total = (list: Sample[]): number => list.some(sample => sample.key !== undefined)
      ? new Set(list.map(sample => sample.key ?? '')).size
      : list.reduce((sum, sample) => sum + sample.v, 0)
    const values: Record<string, StatCell> = {}
    for (const column of columns) values[column.id] = total(samples.filter(sample => columnOf(sample) === column.id))
    const n = kind === 'ms' ? {
      values: Object.fromEntries(columns.map(column => [column.id, samples.filter(sample => columnOf(sample) === column.id).length])),
      combined: samples.length,
    } : undefined
    rows.push({ metric, label, kind, values, combined: total(samples), ...(n === undefined ? {} : { n }) })
  }
  const spreadRow = (metric: string, label: string, samples: Sample[]): void => {
    const cell = (list: Sample[]): StatCell => list.length === 0 ? null : { median: median(list.map(sample => sample.v))!, p90: p90(list.map(sample => sample.v))!, n: list.length }
    const values: Record<string, StatCell> = {}
    for (const column of columns) values[column.id] = cell(samples.filter(sample => columnOf(sample) === column.id))
    rows.push({ metric, label, kind: 'spread', values, combined: cell(samples) })
  }

  // ----- Review rows: the shared records, each id once.
  const records = mergedRecords(facts).filter(record => keep(record.projectId))
  const recordsInRange = records.filter(record => inRange(when(record)))
  const ofRecord = (record: StatReview, extra: Partial<Sample> = {}): Sample => ({ project: record.projectId, node: record.nodeId, v: 1, ...extra })
  const states = (...wanted: StatReview['state'][]): Sample[] => recordsInRange.filter(record => wanted.includes(record.state)).map(record => ofRecord(record))
  countRow('reviews', 'Reviews done', states('approved', 'sent back', 'asked the person'))
  countRow('sentBack', 'Sent back', states('sent back'))
  const sentBack = recordsInRange.filter(record => record.state === 'sent back')
  for (const [reason, label] of Object.entries(REVIEW_REASON_LABELS)) {
    countRow(`sentBack:${reason}`, `Sent back for: ${label}`, sentBack.filter(record => record.reasons?.includes(reason)).map(record => ofRecord(record)))
  }
  countRow('sentBack:unknown', 'Sent back for: unknown', sentBack.filter(record => !record.reasons?.length).map(record => ofRecord(record)))
  countRow('approved', 'Approved', states('approved'))
  countRow('askedPerson', 'Asked the person', states('asked the person'))
  countRow('failed', 'Failed', states('failed'))
  countRow('cancelled', 'Cancelled', states('cancelled'))
  countRow('timedOut', 'Timed out', recordsInRange.filter(record => record.state === 'failed' && record.timedOut).map(record => ofRecord(record)))
  const otherFailures = recordsInRange.filter(record => record.state === 'failed' && !record.timedOut && record.cause !== undefined)
  for (const cause of new Set(otherFailures.map(record => record.cause!))) {
    countRow(`failed:${cause}`, cause, otherFailures.filter(record => record.cause === cause).map(record => ofRecord(record)))
  }

  // A task's rows count in the column of the computer that gave its latest verdict.
  const verdicts = new Map<string, StatReview[]>()
  for (const record of recordsInRange) if (VERDICTS.has(record.state)) verdicts.set(record.taskId, [...(verdicts.get(record.taskId) ?? []), record])
  const boardOf = new Map<string, StatTaskState & { mine: boolean }>()
  for (const fact of facts) for (const task of fact.tasks) {
    const mine = task.ownerNode === fact.nodeId
    const kept = boardOf.get(task.taskId)
    if (kept === undefined || (mine && !kept.mine)) boardOf.set(task.taskId, { ...task, mine })
  }
  const reviewed: Sample[] = []
  const twice: Sample[] = []
  const blocked: Sample[] = []
  const cleared: Sample[] = []
  for (const [taskId, list] of verdicts) {
    list.sort(verdictOrder)
    const latest = list[list.length - 1]!
    const sample = ofRecord(latest)
    reviewed.push(sample)
    if (list.length >= 2) twice.push(sample)
    const board = boardOf.get(taskId)
    const done = board?.status === 'Done'
    if (latest.state === 'sent back' && board !== undefined && !done && board.dispatchState !== 'awaiting_merge') blocked.push(sample)
    const firstBack = list.findIndex(record => record.state === 'sent back')
    if (firstBack >= 0 && (done || list.slice(firstBack + 1).some(record => record.state === 'approved'))) cleared.push(sample)
  }
  countRow('tasksReviewed', 'Tasks reviewed', reviewed)
  countRow('reviewedTwice', 'Tasks reviewed twice or more', twice)
  countRow('blockedNow', 'Blocked now', blocked)
  countRow('cleared', 'Cleared after a send-back', cleared)

  // ----- Work rows: each computer's own journal.
  const all: Line[] = []
  for (const fact of facts) for (const step of fact.steps) if (keep(step.projectId)) all.push({ step, node: fact.nodeId })
  all.sort((a, b) => a.step.at - b.step.at)
  const ofStep = (item: Line, extra: Partial<Sample> = {}): Sample => ({ project: item.step.projectId, node: item.node, v: 1, ...extra })
  const lines = (name: StatStepName, test: (step: StatStep) => boolean = () => true): Line[] => all.filter(item => item.step.step === name && inRange(item.step.at) && test(item.step))

  const refused = lines('review.not_started', step => step.reviewId === undefined).map(item => ofStep(item))
  countRow('notStarted', 'Not started', [...states('not started'), ...refused])
  countRow('created', 'Tasks created', lines('task.created').map(item => ofStep(item)))
  countRow('startedTasks', 'Tasks started', lines('task.started').map(item => ofStep(item, { key: item.step.taskId })))
  countRow('runs', 'Runs', lines('task.started').map(item => ofStep(item)))
  const sharedDone = facts.some(fact => fact.done !== undefined)
  const done = distinctDone(facts).filter(task => keep(task.projectId) && inRange(task.at))
  countRow('done', 'Tasks Done', sharedDone
    ? done.map(task => ({ project: task.projectId, node: task.ownerNode ?? '', v: 1, key: task.taskId }))
    : lines('task.done').map(item => ofStep(item, { key: item.step.taskId })))
  countRow('sentBackByPerson', 'Sent back by the person', lines('task.sent_back', step => step.by === 'person' || (step.by?.startsWith('person:') ?? false)).map(item => ofStep(item)))

  // ----- Merges, once per task across all computers.
  const merged = taskMerges(all)
  const mergeSamples = (app: boolean): Sample[] => [...merged].filter(([, merge]) => merge.app === app && inRange(merge.at)).map(([taskId, merge]) => ({ project: merge.project, node: merge.node, v: 1, key: taskId }))
  countRow('mergedByApp', 'Merged by the app', mergeSamples(true))
  countRow('mergedByHand', 'Merged by hand', mergeSamples(false))

  // ----- Busy time: run durations from the journal, review durations from the records.
  const busy = new Map<string, number>()
  const busySamples: Sample[] = []
  const addBusy = (agentId: string | undefined, ms: number, sample: Sample): void => {
    busySamples.push({ ...sample, v: ms })
    if (agentId !== undefined) busy.set(agentId, (busy.get(agentId) ?? 0) + ms)
  }
  for (const item of lines('task.run_finished')) if (item.step.ms !== undefined && item.step.ms >= 0) addBusy(item.step.agentId, item.step.ms, ofStep(item))
  const reviewing: Sample[] = []
  const waitingForReviewer: Sample[] = []
  for (const record of records) {
    const starts = record.starts?.length ? record.starts : record.startedAt === undefined ? [] : [record.startedAt]
    if (starts.length > 0 && record.createdAt <= starts[0]! && inRange(starts[0]!)) waitingForReviewer.push(ofRecord(record, { v: starts[0]! - record.createdAt }))
    if (record.finishedAt !== undefined && starts.length > 0 && inRange(record.finishedAt) && record.finishedAt >= starts[starts.length - 1]!) {
      const ms = record.finishedAt - starts[starts.length - 1]!
      reviewing.push(ofRecord(record, { v: ms }))
      addBusy(record.agentId, ms, ofRecord(record))
    }
  }
  countRow('busyMs', 'Agent busy time', busySamples, 'ms')

  countRow('checkWaits', 'Check waits', lines('check.waiting').map(item => ofStep(item)))
  countRow('checkWaitsAbandoned', 'Abandoned check waits', lines('check.abandoned').map(item => ofStep(item)))
  const waitSamples = [...lines('check.started', step => step.waited !== false), ...lines('check.abandoned')]
    .filter(item => item.step.ms !== undefined).map(item => ofStep(item, { v: item.step.ms! }))
  countRow('checkWaitMs', 'Time waiting for checks', waitSamples, 'ms')

  // ----- Timings: an end pairs with the latest earlier start of the same task, from any computer.
  const startsByName = new Map<StatStepName, Map<string, StatStep[]>>()
  const startsFor = (name: StatStepName): Map<string, StatStep[]> => {
    let map = startsByName.get(name)
    if (map === undefined) {
      map = new Map()
      for (const item of all) if (item.step.step === name) map.set(item.step.taskId, [...(map.get(item.step.taskId) ?? []), item.step])
      startsByName.set(name, map)
    }
    return map
  }
  const latestBefore = (name: StatStepName, taskId: string, at: number): StatStep | undefined => {
    let found: StatStep | undefined
    for (const step of startsFor(name).get(taskId) ?? []) if (step.at <= at) found = step
    return found
  }
  const pair = (end: StatStepName, start: StatStepName, only: (item: Line) => boolean = () => true): Sample[] => {
    const samples: Sample[] = []
    for (const item of all) {
      if (item.step.step !== end || !inRange(item.step.at) || !only(item)) continue
      const before = latestBefore(start, item.step.taskId, item.step.at)
      if (before !== undefined && before !== item.step) samples.push(ofStep(item, { v: item.step.at - before.at }))
    }
    return samples
  }
  const firstStart = new Set<StatStep>()
  for (const list of startsFor('task.started').values()) firstStart.add(list[0]!)
  spreadRow('waitToStart', 'Waiting to start', pair('task.started', 'task.created', item => firstStart.has(item.step)))
  spreadRow('building', 'Building', lines('task.run_finished').filter(item => item.step.ms !== undefined).map(item => ofStep(item, { v: item.step.ms! })))
  spreadRow('check', 'Each check', lines('check.finished').filter(item => item.step.ms !== undefined).map(item => ofStep(item, { v: item.step.ms! })))
  spreadRow('checkWait', 'Waiting for checks', waitSamples)
  spreadRow('waitForReviewer', 'Waiting for a reviewer', waitingForReviewer)
  spreadRow('reviewing', 'Reviewing', reviewing)
  spreadRow('reviewToApproval', 'Review to approval', pair('task.approved', 'task.finished'))
  spreadRow('inReview', 'In Review', pair('task.done', 'task.finished'))
  spreadRow('approvalToDone', 'Approval to Done', pair('task.done', 'task.approved'))
  spreadRow('startToDone', 'Start to Done', sharedDone
    ? done.flatMap(task => {
      const start = startsFor('task.started').get(task.taskId)?.[0]
      return start === undefined || start.at > task.at ? [] : [{ project: task.projectId, node: task.ownerNode ?? '', v: task.at - start.at }]
    })
    : pair('task.done', 'task.started'))

  // ----- Agents, by busy time.
  const span = Math.max(1, Math.min(to, now) - from)
  const agents = [...busy].map(([id, busyMs]) => ({ id, name: agentNames.get(id) ?? id, busyMs, share: busyMs / span })).sort((a, b) => b.busyMs - a.busyMs)
  return { columns, rows, agents }
}

/** Reviews one computer gave of another's tasks, over the range. */
export interface FlowPair { builder: string; reviewer: string; count: number }
/** Merges of one builder computer's tasks, over the range. */
export interface FlowMerge { builder: string; byApp: number; byHand: number }
export interface FlowNode {
  nodeId: string
  done: number
  reviews: number
  /** Merges written by this computer; only the merger has any. */
  merged: number
  /** The share of this computer's reviewed tasks whose first verdict was not a send-back; null with none. */
  firstPass: number | null
  building: number | null
  waitForReviewer: number | null
}
export interface FlowAgent { agentId: string; done: number; reviews: number; sentBack: number; firstPass: number | null; busyMs: number }
export interface FlowLiveReview { id: string; taskId: string; code: string; builder?: string; reviewer: string; agentId: string; state: 'queued' | 'reviewing' }
export interface FlowLiveMerge { taskId: string; code: string; builder: string; merger: string }
export interface NetworkFlows {
  /** The builder computer of each task that has one. */
  builders: Record<string, string>
  pairs: FlowPair[]
  merges: FlowMerge[]
  nodes: FlowNode[]
  agents: FlowAgent[]
  live: { reviews: FlowLiveReview[]; merges: FlowLiveMerge[] }
}

const UNNAMED_TASK = 'a task'

/**
 * @param facts - the answers of the computers, each one this computer's own.
 * @param options - `mergerId` is the computer that merges into main; `now` is the clock.
 * @returns the flows of work between computers over the range.
 */
export function networkFlows(facts: readonly StatFacts[], options: { mergerId: string; now?: number }): NetworkFlows {
  const from = facts[0]?.from ?? 0
  const to = facts[0]?.to ?? 0
  const inRange = (at: number): boolean => at >= from && at <= to

  // Builder: the owner named by the owner's own copy, else by any copy, else the computer whose journal started the task.
  const board = new Map<string, StatTaskState & { mine: boolean }>()
  const codes = new Map<string, string>()
  for (const fact of facts) for (const task of fact.tasks) {
    const mine = task.ownerNode === fact.nodeId
    const kept = board.get(task.taskId)
    if (kept === undefined || (mine && !kept.mine)) board.set(task.taskId, { ...task, mine })
    if (task.code !== undefined && task.code !== '' && !codes.has(task.taskId)) codes.set(task.taskId, task.code)
  }
  const startedOn = new Map<string, { at: number; node: string; agentId?: string }>()
  const assigned = new Map<string, string>()
  for (const fact of facts) for (const item of fact.steps) {
    if (item.step === 'task.started') {
      const kept = startedOn.get(item.taskId)
      if (kept === undefined || item.at < kept.at) startedOn.set(item.taskId, { at: item.at, node: fact.nodeId, ...(item.agentId === undefined ? {} : { agentId: item.agentId }) })
    } else if (item.step === 'task.created' && item.agentId !== undefined && !assigned.has(item.taskId)) assigned.set(item.taskId, item.agentId)
  }
  const builderOf = (taskId: string): string | undefined => board.get(taskId)?.ownerNode ?? startedOn.get(taskId)?.node
  const builders: Record<string, string> = {}
  for (const taskId of new Set([...board.keys(), ...startedOn.keys()])) {
    const builder = builderOf(taskId)
    if (builder !== undefined) builders[taskId] = builder
  }
  const codeOf = (taskId: string): string => codes.get(taskId) ?? UNNAMED_TASK

  // Reviews: each record once, only verdicts in the range.
  const records = mergedRecords(facts)
  const verdicts = records.filter(record => VERDICTS.has(record.state) && inRange(when(record)))
  const pairCounts = new Map<string, FlowPair>()
  for (const record of verdicts) {
    const builder = builders[record.taskId]
    if (builder === undefined || builder === record.nodeId) continue
    const key = `${builder}\u0000${record.nodeId}`
    const pair = pairCounts.get(key) ?? { builder, reviewer: record.nodeId, count: 0 }
    pair.count++
    pairCounts.set(key, pair)
  }

  // First pass: per task, was the first verdict not a send-back.
  const byTask = new Map<string, StatReview[]>()
  for (const record of verdicts) byTask.set(record.taskId, [...(byTask.get(record.taskId) ?? []), record])
  const firstPassOf = (tally: Map<string, { total: number; clean: number }>, key: string | undefined, clean: boolean): void => {
    if (key === undefined) return
    const entry = tally.get(key) ?? { total: 0, clean: 0 }
    entry.total++
    if (clean) entry.clean++
    tally.set(key, entry)
  }
  const nodeTally = new Map<string, { total: number; clean: number }>()
  const agentTally = new Map<string, { total: number; clean: number }>()
  for (const [taskId, list] of byTask) {
    const first = [...list].sort(verdictOrder)[0]!
    const clean = first.state !== 'sent back'
    firstPassOf(nodeTally, builders[taskId], clean)
    firstPassOf(agentTally, startedOn.get(taskId)?.agentId ?? assigned.get(taskId), clean)
  }
  const share = (tally: Map<string, { total: number; clean: number }>, key: string): number | null => {
    const entry = tally.get(key)
    return entry === undefined || entry.total === 0 ? null : entry.clean / entry.total
  }

  // Merges, once per task, by the builder computer.
  const all: Line[] = []
  for (const fact of facts) for (const item of fact.steps) all.push({ step: item, node: fact.nodeId })
  all.sort((a, b) => a.step.at - b.step.at)
  const taskMerged = taskMerges(all)
  const mergeCounts = new Map<string, FlowMerge>()
  const mergedOn = new Map<string, number>()
  for (const [taskId, merge] of taskMerged) {
    if (!inRange(merge.at)) continue
    mergedOn.set(merge.node, (mergedOn.get(merge.node) ?? 0) + 1)
    const builder = builders[taskId]
    if (builder === undefined) continue
    const entry = mergeCounts.get(builder) ?? { builder, byApp: 0, byHand: 0 }
    if (merge.app) entry.byApp++
    else entry.byHand++
    mergeCounts.set(builder, entry)
  }

  // Per computer and per agent.
  const table = statsTable(facts, { by: 'computer', ...(options.now === undefined ? {} : { now: options.now }) })
  const cell = (metric: string, node: string): StatCell => table.rows.find(item => item.metric === metric)?.values[node] ?? null
  const medianOf = (metric: string, node: string): number | null => {
    const value = cell(metric, node)
    return value !== null && typeof value === 'object' ? value.median : null
  }
  const doneOn = new Map<string, Set<string>>()
  const doneBy = new Map<string, Set<string>>()
  for (const fact of facts) for (const item of fact.steps) {
    if (item.step !== 'task.done' || !inRange(item.at)) continue
    doneOn.set(fact.nodeId, (doneOn.get(fact.nodeId) ?? new Set()).add(item.taskId))
    if (item.agentId !== undefined) doneBy.set(item.agentId, (doneBy.get(item.agentId) ?? new Set()).add(item.taskId))
  }
  const given = new Map<string, number>()
  const agentReviews = new Map<string, { reviews: number; sentBack: number }>()
  for (const record of verdicts) {
    given.set(record.nodeId, (given.get(record.nodeId) ?? 0) + 1)
    const entry = agentReviews.get(record.agentId) ?? { reviews: 0, sentBack: 0 }
    entry.reviews++
    if (record.state === 'sent back') entry.sentBack++
    agentReviews.set(record.agentId, entry)
  }
  const nodes: FlowNode[] = facts.map(fact => ({
    nodeId: fact.nodeId,
    done: doneOn.get(fact.nodeId)?.size ?? 0,
    reviews: given.get(fact.nodeId) ?? 0,
    merged: mergedOn.get(fact.nodeId) ?? 0,
    firstPass: share(nodeTally, fact.nodeId),
    building: medianOf('building', fact.nodeId),
    waitForReviewer: medianOf('waitForReviewer', fact.nodeId),
  }))
  const busy = new Map(table.agents.map(agent => [agent.id, agent.busyMs]))
  const agentIds = new Set<string>([...doneBy.keys(), ...agentReviews.keys(), ...agentTally.keys(), ...busy.keys()])
  const agents: FlowAgent[] = [...agentIds].map(agentId => ({
    agentId,
    done: doneBy.get(agentId)?.size ?? 0,
    reviews: agentReviews.get(agentId)?.reviews ?? 0,
    sentBack: agentReviews.get(agentId)?.sentBack ?? 0,
    firstPass: share(agentTally, agentId),
    busyMs: busy.get(agentId) ?? 0,
  }))

  // Live: reviews not yet decided, and merges that began and have neither finished nor been blocked.
  const liveReviews: FlowLiveReview[] = records
    .filter((record): record is StatReview & { state: 'queued' | 'reviewing' } => record.state === 'queued' || record.state === 'reviewing')
    .map(record => ({
      id: record.id, taskId: record.taskId, code: codeOf(record.taskId), reviewer: record.nodeId, agentId: record.agentId, state: record.state,
      ...(builders[record.taskId] === undefined ? {} : { builder: builders[record.taskId]! }),
    }))
  const lastMerge = new Map<string, StatStep>()
  for (const item of all) if (item.step.step === 'merge.merging' || item.step.step === 'merge.merged' || item.step.step === 'merge.blocked') lastMerge.set(item.step.taskId, item.step)
  const liveMerges: FlowLiveMerge[] = []
  for (const [taskId, last] of lastMerge) {
    const builder = builders[taskId]
    if (last.step === 'merge.merging' && builder !== undefined) liveMerges.push({ taskId, code: codeOf(taskId), builder, merger: options.mergerId })
  }

  return { builders, pairs: [...pairCounts.values()], merges: [...mergeCounts.values()], nodes, agents, live: { reviews: liveReviews, merges: liveMerges } }
}
