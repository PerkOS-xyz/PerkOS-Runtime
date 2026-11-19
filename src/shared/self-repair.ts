/**
 * The self-repair score: per project and per day, what the app moved alone, what it handed to the person, and what
 * the person or a coordinator moved by hand.
 *
 * A repeated question about the same task and reason counts once, and so does the same hand move on one task. Every
 * function here is pure: the main process reads the journals, and this module only counts.
 */

import { median, p90 } from './stats'

/** What the app moved alone. A later repair adds its own event here. task.merged_main and merge.retried are routine. */
export const REPAIRED_EVENTS: readonly string[] = ['repair.retried', 'repair.reviewer', 'repair.sent_back', 'repair.merging_main', 'repair.rewrote', 'repair.split', 'repair.reassigned', 'repair.size_split', 'merge.again', 'merge.checks_back', 'repair.build_commands_moved']

/**
 * What the app handed to the person: a question about a task (not a reminder, `asked: false`), the reviewer asking
 * them, and the health notices. An entry ending in a dot stands for every event that starts with it.
 */
export const HANDED_EVENTS: readonly string[] = ['repair.asked', 'repair.build_commands_asked', 'review.asked_person', 'health.']

/** What can be moved by hand; counted only when the person or a coordinator did it. */
export const BY_HAND_EVENTS: readonly string[] = ['task.sent_back', 'task.approved', 'task.stopped', 'review.asked_again']

/** The event that ends the wait of a question handed to the person. */
export const SETTLED_EVENT = 'coordination.settled'

/** One journal line the score reads. */
export interface RepairStep {
  /** Milliseconds since the epoch. */
  at: number
  event: string
  /** Empty for a health notice, which is about the computer and not one task. */
  taskId: string
  /** Empty for a health notice, which belongs to no single project. */
  projectId: string
  taskCode?: string
  runId?: string
  /** Who set it going, as the journal writes it. */
  by?: string
  /** `data.reason`, or the cause of a health notice. */
  reason?: string
  /** How long the notice stood before the app moved it, in milliseconds. */
  stuckMs?: number
  /** `data.asked` of repair.asked: false for a reminder about a question that stands. */
  asked?: boolean
  /** Whether a measured change exceeded a size limit. */
  over?: boolean
}

export type SelfRepairKind = 'repaired' | 'handed' | 'byHand'

const listed = (list: readonly string[], event: string): boolean => list.some(each => each.endsWith('.') ? event.startsWith(each) : each === event)

/** @returns whether an event is one the score reads, before its `by` or project is known. */
export function isRepairEvent(event: string): boolean {
  return event === 'size.measured' || event === 'size.declined' || event === SETTLED_EVENT
    || listed(REPAIRED_EVENTS, event) || listed(HANDED_EVENTS, event) || listed(BY_HAND_EVENTS, event)
}

/** @returns whether `by` names the person or a coordinator, also behind a linked computer. */
export function byHuman(by: string | undefined): boolean {
  if (by === undefined) return false
  const behind = by.replace(/^computer:[^/]*\//, '')
  return behind.startsWith('person') || behind.startsWith('coordinator')
}

/**
 * @param reviewer - whether the step's project is reviewed by a reviewer agent: only there is an approval a hand move.
 * @returns what a step counts as, or undefined when it counts as nothing.
 */
export function selfRepairKind(step: RepairStep, reviewer: boolean): SelfRepairKind | undefined {
  if (listed(REPAIRED_EVENTS, step.event)) return 'repaired'
  if (step.event === 'health.settled') return undefined
  if (listed(HANDED_EVENTS, step.event)) return step.event === 'repair.asked' && step.asked === false ? undefined : 'handed'
  if (listed(BY_HAND_EVENTS, step.event) && byHuman(step.by) && (step.event !== 'task.approved' || reviewer)) return 'byHand'
  return undefined
}

/** @returns the reason a step was moved or handed, readable when the line names none. */
function reasonOf(step: RepairStep): string {
  if (step.reason !== undefined && step.reason.trim() !== '') return step.reason.trim()
  if (step.event === 'review.asked_person') return 'the reviewer asked you'
  if (step.event.startsWith('health.')) return step.event.slice('health.'.length)
  return 'unknown'
}

/** @returns the key a step counts once under: its task and reason, or its task and event for a hand move. */
export function selfRepairKey(step: RepairStep, kind: SelfRepairKind): string {
  if (step.event.startsWith('repair.build_commands_') && step.runId !== undefined) return `${kind}\0${step.taskId}\0${step.runId}`
  return `${kind}\0${step.taskId}\0${kind === 'byHand' ? step.event : reasonOf(step)}`
}

export interface SelfRepairReason { reason: string; count: number; tasks: string[] }

export interface SelfRepairCounts {
  repaired: number
  handed: number
  byHand: number
  /** repaired / (repaired + handed + byHand); 0 when there is nothing to count. */
  share: number
  /** How long work stood stuck before the app moved it, in milliseconds; null when no repair said. */
  stuck: { median: number; p90: number } | null
  /** The typical time a handed task waited until its question was settled, in milliseconds; null when none was. */
  settledMs: number | null
  /** The three reasons handed most often, with the codes of their tasks. */
  topHanded: SelfRepairReason[]
}

export interface SelfRepairDay extends SelfRepairCounts {
  /** The local day, as YYYY-MM-DD. */
  day: string
}

export interface SelfRepairProject {
  projectId: string
  name: string
  /** The whole range. */
  total: SelfRepairCounts
  /** Each day of the range, oldest first. */
  days: SelfRepairDay[]
}

export interface SelfRepairProjectInfo { id: string; name: string; review?: string }

const pad = (value: number): string => String(value).padStart(2, '0')
/** @returns the local day of a time, as YYYY-MM-DD. */
export function dayOf(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Counts one set of steps, all of one project.
 * @param steps - the steps in the range.
 * @param all - every step of the project, for the settling of a question after the range.
 */
function counts(steps: readonly RepairStep[], all: readonly RepairStep[], reviewer: boolean): SelfRepairCounts {
  const seen = { repaired: new Set<string>(), handed: new Set<string>(), byHand: new Set<string>() }
  const stuck: number[] = []
  const firstHanded = new Map<string, RepairStep>()
  for (const step of steps) {
    const kind = selfRepairKind(step, reviewer)
    if (kind === undefined) continue
    const key = selfRepairKey(step, kind)
    seen[kind].add(key)
    if (kind === 'repaired' && step.stuckMs !== undefined && step.stuckMs >= 0) stuck.push(step.stuckMs)
    if (kind === 'handed') {
      const before = firstHanded.get(key)
      if (before === undefined || step.at < before.at) firstHanded.set(key, step)
    }
  }
  const settled = all.filter(step => step.event === SETTLED_EVENT && step.taskId !== '')
  const waits: number[] = []
  const reasons = new Map<string, { tasks: Set<string> }>()
  for (const step of firstHanded.values()) {
    const end = settled.filter(each => each.taskId === step.taskId && each.at >= step.at).sort((a, b) => a.at - b.at)[0]
    if (end !== undefined) waits.push(end.at - step.at)
    const reason = reasonOf(step)
    const entry = reasons.get(reason) ?? { tasks: new Set<string>() }
    entry.tasks.add(step.taskCode ?? step.taskId)
    reasons.set(reason, entry)
  }
  const repaired = seen.repaired.size
  const handed = seen.handed.size
  const byHand = seen.byHand.size
  const sum = repaired + handed + byHand
  return {
    repaired, handed, byHand,
    share: sum === 0 ? 0 : repaired / sum,
    stuck: stuck.length === 0 ? null : { median: median(stuck)!, p90: p90(stuck)! },
    settledMs: median(waits),
    topHanded: [...reasons].map(([reason, entry]) => ({ reason, count: entry.tasks.size, tasks: [...entry.tasks].filter(Boolean).sort() }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 3),
  }
}

/**
 * @param steps - the journal lines of every computer; the same line read twice counts once.
 * @param projects - the projects to count, with their review setting.
 * @param range - from and to, in milliseconds.
 * @returns per project with something to count, the whole range and each local day of it.
 */
export function selfRepairScore(steps: readonly RepairStep[], projects: readonly SelfRepairProjectInfo[], range: { from: number; to: number }): SelfRepairProject[] {
  const result: SelfRepairProject[] = []
  const days: string[] = []
  // Calendar days from noon, so a change of clock never skips one.
  const last = dayOf(range.to)
  for (const date = new Date(range.from); dayOf(date.getTime()) <= last && days.length < 400; date.setDate(date.getDate() + 1)) {
    date.setHours(12, 0, 0, 0)
    days.push(dayOf(date.getTime()))
  }
  for (const project of projects) {
    const reviewer = project.review === 'reviewer'
    const all = steps.filter(step => step.projectId === project.id)
    const inRange = all.filter(step => step.at >= range.from && step.at <= range.to)
    const total = counts(inRange, all, reviewer)
    if (total.repaired + total.handed + total.byHand === 0) continue
    result.push({
      projectId: project.id, name: project.name, total,
      days: days.map(day => ({ day, ...counts(inRange.filter(step => dayOf(step.at) === day), all, reviewer) })),
    })
  }
  return result
}

/**
 * Counts the steps of every project together, as the Health view does for this computer's last day.
 * @param reviewers - the ids of the projects reviewed by a reviewer agent.
 */
export function selfRepairTotals(steps: readonly RepairStep[], reviewers: ReadonlySet<string>): { repaired: number; handed: number; byHand: number } {
  const seen = { repaired: new Set<string>(), handed: new Set<string>(), byHand: new Set<string>() }
  for (const step of steps) {
    const kind = selfRepairKind(step, reviewers.has(step.projectId))
    if (kind !== undefined) seen[kind].add(selfRepairKey(step, kind))
  }
  return { repaired: seen.repaired.size, handed: seen.handed.size, byHand: seen.byHand.size }
}

/**
 * Reads one parsed journal line.
 * @returns the step, or undefined when the score does not read it.
 */
export function repairStepOf(entry: Record<string, unknown>): RepairStep | undefined {
  const event = entry['event']
  if (typeof event !== 'string' || !isRepairEvent(event)) return undefined
  const at = typeof entry['ts'] === 'string' ? Date.parse(entry['ts']) : NaN
  if (!Number.isFinite(at)) return undefined
  const taskId = typeof entry['taskId'] === 'string' ? entry['taskId'] : ''
  // Only a health notice is about no task.
  if (taskId === '' && !event.startsWith('health.')) return undefined
  const data = typeof entry['data'] === 'object' && entry['data'] !== null ? entry['data'] as Record<string, unknown> : {}
  const reason = typeof data['reason'] === 'string' ? data['reason'] : typeof data['cause'] === 'string' ? data['cause'] : undefined
  return {
    at, event, taskId,
    ...(event.startsWith('repair.build_commands_') && typeof entry['runId'] === 'string' ? { runId: entry['runId'] } : {}),
    projectId: typeof entry['projectId'] === 'string' ? entry['projectId'] : '',
    ...(typeof entry['taskCode'] === 'string' && entry['taskCode'] !== '' ? { taskCode: entry['taskCode'] } : {}),
    ...(typeof entry['by'] === 'string' ? { by: entry['by'] } : {}),
    ...(reason === undefined || event.startsWith('task.') ? {} : { reason: reason.slice(0, 200) }),
    ...(typeof data['stuckMs'] === 'number' && Number.isFinite(data['stuckMs']) ? { stuckMs: data['stuckMs'] } : {}),
    ...(typeof data['asked'] === 'boolean' ? { asked: data['asked'] } : {}),
    ...(typeof data['over'] === 'boolean' ? { over: data['over'] } : {}),
  }
}

export interface SizeCounts {
  measured: number
  over: number
  declined: number
  split: number
  handed: number
}

const sizeReasons = new Set(['it is larger than the merge limit', 'diff too large for every reviewer', 'change size before review'])

export function sizeScore(steps: readonly RepairStep[], range: { from: number; to: number }): Map<string, SizeCounts> {
  const projects = new Map<string, {
    measured: number
    over: number
    declined: Set<string>
    split: Map<string, number>
    handed: Map<string, number>
  }>()
  for (const step of steps) {
    if (step.at < range.from || step.at > range.to || step.projectId === '') continue
    const handed = step.event === 'repair.asked' && step.asked !== false && sizeReasons.has(reasonOf(step))
    if (!handed && step.event !== 'size.measured' && step.event !== 'size.declined' && step.event !== 'repair.size_split') continue
    const project = projects.get(step.projectId) ?? {
      measured: 0, over: 0, declined: new Set<string>(), split: new Map<string, number>(), handed: new Map<string, number>(),
    }
    projects.set(step.projectId, project)
    if (step.event === 'size.measured') {
      project.measured++
      if (step.over === true) project.over++
    } else if (step.event === 'size.declined') {
      project.declined.add(step.taskId)
    } else if (step.event === 'repair.size_split') {
      project.split.set(step.taskId, Math.min(project.split.get(step.taskId) ?? Infinity, step.at))
    } else {
      project.handed.set(step.taskId, Math.max(project.handed.get(step.taskId) ?? -Infinity, step.at))
    }
  }
  const scores = new Map<string, SizeCounts>()
  for (const [id, project] of projects) {
    let split = 0
    for (const [taskId, at] of project.split) {
      if ((project.handed.get(taskId) ?? -Infinity) < at) split++
    }
    scores.set(id, { measured: project.measured, over: project.over, declined: project.declined.size, split, handed: project.handed.size })
  }
  return scores
}

export function sizeScoreLine(counts: SizeCounts): string {
  return `Size: ${counts.measured} ${counts.measured === 1 ? 'change' : 'changes'} measured, ${counts.over} over your limits, ${counts.split} split by Sparky, ${counts.handed} handed to you`
}

/** @returns "12 repaired alone, 5 handed to you, 3 moved by hand (60%)". */
export function selfRepairLine(counts: Pick<SelfRepairCounts, 'repaired' | 'handed' | 'byHand' | 'share'>): string {
  return `${counts.repaired} repaired alone, ${counts.handed} handed to you, ${counts.byHand} moved by hand (${Math.round(counts.share * 100)}%)`
}
