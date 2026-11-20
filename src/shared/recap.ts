/**
 * The recap on Home: what happened since the person last looked. Every function here is pure; the window reads
 * the facts of the computers and this module decides the range, the counts, the folded state and the words.
 */
import type { StatCell, StatDone, StatFacts, StatHeld, StatRow, StatStep, StatsTable } from './stats'

export type RecapView = 'since' | 'today' | 'week'

/** The shared record that holds when the person last pressed "Got it": the global scope, entity `person`, id `recap`, field `seenAt`. */
export const RECAP_ENTITY = 'person'
export const RECAP_ID = 'recap'
export const RECAP_FIELD = 'seenAt'

const MINUTE = 60_000
const DAY = 86_400_000
/** The recap never reaches back further than this. */
export const RECAP_MAX_MS = 7 * DAY
/** A range shorter than this starts folded. */
export const RECAP_FOLD_MS = 60 * MINUTE
/** The name of the part that holds Done tasks no computer owns. */
export const EARLIER_TASKS = 'Earlier tasks'

export interface RecapRange { from: number; to: number }

export function startOfDay(at: number, daysBack = 0): number {
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  day.setDate(day.getDate() - daysBack)
  return day.getTime()
}

/**
 * @param view - which switch is on.
 * @param now - the clock, in milliseconds.
 * @param seenAt - when the person pressed "Got it" last, if ever.
 * @returns the range: since the mark (or local midnight without one), today, or the last 7 local days; never more than 7 days.
 */
export function recapRange(view: RecapView, now: number, seenAt?: number): RecapRange {
  const midnight = startOfDay(now)
  const from = view === 'week' ? startOfDay(now, 6)
    : view === 'today' ? midnight
      : seenAt !== undefined && Number.isFinite(seenAt) && seenAt <= now ? seenAt : midnight
  return { from: Math.max(from, now - RECAP_MAX_MS), to: now }
}

/** @returns whether the card starts folded: a short range, or nothing Done and nothing waiting. */
export function recapStartsFolded(range: RecapRange, done: number, waiting: number): boolean {
  return range.to - range.from < RECAP_FOLD_MS || (done === 0 && waiting === 0)
}

/** The one line a folded card shows. */
export function foldedLine(done: number, waiting: number, label = 'Today'): string {
  return `${label}: ${done} Done · ${waiting} ${waiting === 1 ? 'waits' : 'wait'} for you`
}

/** "1 h 14 min", "35 min", "2 h", "under 1 min". */
export function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE)
  if (minutes < 1) return 'under 1 min'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** "6 h ago", "12 min ago", "3 d ago". */
export function agoText(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / MINUTE))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (value: number): string => String(value).padStart(2, '0')

/** "Mon 16 Nov 23:00", in local time. */
export function dayTime(at: number): string {
  const date = new Date(at)
  return `${WEEKDAYS[date.getDay()]} ${date.getDate()} ${MONTHS[date.getMonth()]} ${two(date.getHours())}:${two(date.getMinutes())}`
}

/** "Mon 16 Nov 23:00 to Tue 17 Nov 09:00, 10 h". */
export function rangeLabel(range: RecapRange): string {
  return `${dayTime(range.from)} to ${dayTime(range.to)}, ${duration(range.to - range.from)}`
}

/** "Mon 16 Nov", for a day. */
export const dayName = (at: number): string => {
  const date = new Date(at)
  return `${WEEKDAYS[date.getDay()]} ${date.getDate()} ${MONTHS[date.getMonth()]}`
}

/** A computer's name as the recap's bar shows it. */
export function shortName(name: string, longest = 14): string {
  const flat = name.replace(/\s+/g, ' ').trim()
  return flat.length <= longest ? flat : `${flat.slice(0, longest - 1)}…`
}

/** One change of a task's status in the shared records. */
export interface StatusChange { taskId: string; status: string; at: number }

/**
 * @param history - every change of status, in the order it happened.
 * @param board - the status each task has now; a task that is not here was deleted.
 * @param range - the range to count in.
 * @returns for each task still Done and not deleted, when it first went to Done inside the range.
 */
export function firstDone(history: readonly StatusChange[], board: ReadonlyMap<string, string>, range: RecapRange): Map<string, number> {
  const found = new Map<string, number>()
  for (const change of history) {
    if (change.status !== 'Done' || change.at < range.from || change.at > range.to) continue
    if (board.get(change.taskId) !== 'Done') continue
    const kept = found.get(change.taskId)
    if (kept === undefined || change.at < kept) found.set(change.taskId, change.at)
  }
  return found
}

/** @returns the tasks every computer reported as Done, each once; the earliest time and an owner win. */
export function distinctDone(facts: readonly Pick<StatFacts, 'done'>[]): StatDone[] {
  const byId = new Map<string, StatDone>()
  for (const fact of facts) for (const task of fact.done ?? []) {
    const kept = byId.get(task.taskId)
    if (kept === undefined) byId.set(task.taskId, task)
    else byId.set(task.taskId, { ...kept, at: Math.min(kept.at, task.at), ...(kept.ownerNode === undefined && task.ownerNode !== undefined ? { ownerNode: task.ownerNode } : {}), ...(kept.code === undefined && task.code !== undefined ? { code: task.code } : {}) })
  }
  return [...byId.values()].sort((a, b) => b.at - a.at)
}

export interface ComputerPart { nodeId: string | undefined; name: string; count: number }

/**
 * @param done - the Done tasks, each once.
 * @param names - each computer's name by id.
 * @returns one part per computer that owns Done tasks, the most first; tasks with no owner go in "Earlier tasks", last.
 */
export function computerParts(done: readonly Pick<StatDone, 'ownerNode'>[], names: ReadonlyMap<string, string>): ComputerPart[] {
  const counts = new Map<string, number>()
  let earlier = 0
  for (const task of done) {
    if (task.ownerNode === undefined || task.ownerNode === '') earlier += 1
    else counts.set(task.ownerNode, (counts.get(task.ownerNode) ?? 0) + 1)
  }
  const parts: ComputerPart[] = [...counts].map(([nodeId, count]) => ({ nodeId, name: shortName(names.get(nodeId) ?? nodeId.slice(0, 8)), count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  if (earlier > 0) parts.push({ nodeId: undefined, name: EARLIER_TASKS, count: earlier })
  return parts
}

export interface DayBucket { start: number; count: number }

/** @returns one bucket per local day for `days` days ending today, empty days kept. */
export function dayBuckets(times: readonly number[], now: number, days = 7): DayBucket[] {
  const starts = Array.from({ length: days }, (_, index) => startOfDay(now, days - 1 - index))
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? Infinity
    return { start, count: times.filter(at => at >= start && at < end).length }
  })
}

/**
 * Pairs the journal's scheduler.held and scheduler.released lines of each project into time inside the range.
 * A project still held counts up to now.
 */
export function heldTime(steps: readonly StatStep[], range: RecapRange, now: number): StatHeld[] {
  const end = Math.min(range.to, now)
  const byProject = new Map<string, StatStep[]>()
  for (const step of steps) {
    if (step.step !== 'scheduler.held' && step.step !== 'scheduler.released') continue
    byProject.set(step.projectId, [...(byProject.get(step.projectId) ?? []), step])
  }
  const held: StatHeld[] = []
  for (const [projectId, lines] of byProject) {
    lines.sort((a, b) => a.at - b.at)
    let since: number | undefined
    let limit = 0
    let ms = 0
    const close = (until: number): void => {
      if (since === undefined) return
      const from = Math.max(since, range.from)
      const to = Math.min(until, end)
      if (to > from) ms += to - from
      since = undefined
    }
    for (const line of lines) {
      if (line.step === 'scheduler.held') {
        if (since === undefined) since = line.at
        if (line.limit !== undefined) limit = line.limit
      } else close(line.at)
    }
    close(end)
    if (ms > 0) held.push({ projectId, ms, limit })
  }
  return held
}

/** @returns each project's held time of every computer, the longest answer per project (computers share the project's hold). */
export function combineHeld(facts: readonly Pick<StatFacts, 'held'>[]): StatHeld[] {
  const byProject = new Map<string, StatHeld>()
  for (const fact of facts) for (const held of fact.held ?? []) {
    const kept = byProject.get(held.projectId)
    if (kept === undefined || held.ms > kept.ms) byProject.set(held.projectId, held)
  }
  return [...byProject.values()]
}

/** @returns the line about new work waiting for room in Review, or undefined when it did not happen. */
export function heldLine(held: readonly StatHeld[]): { text: string; projectId: string } | undefined {
  const worst = [...held].filter(item => item.ms > 0).sort((a, b) => b.ms - a.ms)[0]
  if (worst === undefined) return undefined
  const total = held.reduce((sum, item) => sum + Math.max(0, item.ms), 0)
  return { projectId: worst.projectId, text: `New work waited ${duration(total)} for room in Review${worst.limit > 0 ? ` (limit ${worst.limit})` : ''}` }
}

/** @returns the line about reviews the app dealt with by itself, or undefined when there were none. */
export function handledLine(failed: number, timedOut: number, causes: readonly { name: string; count: number }[] = []): string | undefined {
  if (!(failed > 0)) return undefined
  const other = Math.max(0, failed - timedOut - causes.reduce((sum, cause) => sum + cause.count, 0))
  const detail = [...(timedOut > 0 ? [`timed out ${timedOut}`] : []),
    ...causes.map(cause => `${cause.name} ${cause.count}`), ...(other > 0 ? [`other ${other}`] : [])].join(', ')
  return `Handled on their own: ${failed} ${failed === 1 ? 'review' : 'reviews'} could not finish and ran again (${detail})`
}

/** The rows of the weekly table, in this order. */
export const WEEK_ROWS: ReadonlyArray<{ metric: string; label: string }> = [
  { metric: 'done', label: 'Done' },
  { metric: 'reviews', label: 'Reviews done' },
  { metric: 'approved', label: 'Approved' },
  { metric: 'sentBack', label: 'Sent back' },
  { metric: 'failed', label: 'Could not finish' },
  { metric: 'reviewedTwice', label: 'Tasks reviewed twice or more' },
  { metric: 'blockedNow', label: 'Blocked now' },
  { metric: 'cleared', label: 'Cleared' },
  { metric: 'mergedByApp', label: 'Merged by the app' },
  { metric: 'mergedByHand', label: 'Merged by hand' },
  { metric: 'busyMs', label: 'Agent busy time' },
]

/** @returns one cell as text: "?" for a computer that could not be reached, never 0. */
export function cellText(cell: StatCell | undefined, kind: StatRow['kind'], missing = false): string {
  if (missing) return '?'
  if (cell === null || cell === undefined) return '–'
  if (typeof cell === 'number') return kind === 'ms' ? duration(cell) : String(cell)
  return duration(cell.median)
}

export interface WeekColumn { id: string; name: string; missing: boolean }
export interface WeekRow { metric: string; label: string; cells: string[]; combined: string }

/**
 * @param table - the table over the facts of the computers that answered.
 * @param by - what the columns are.
 * @param computers - every computer that was asked, in order.
 * @param unreached - the ids of the ones that did not answer.
 * @returns the weekly table with its columns; an unreached computer keeps its column, with "?" in every cell.
 */
export function weekTable(table: StatsTable, by: 'computer' | 'project', computers: readonly { id: string; name: string }[], unreached: ReadonlySet<string>): { columns: WeekColumn[]; rows: WeekRow[] } {
  const columns: WeekColumn[] = by === 'computer'
    ? computers.map(computer => ({ id: computer.id, name: computer.name, missing: unreached.has(computer.id) }))
    : table.columns.map(column => ({ id: column.id, name: column.name, missing: false }))
  const rows = WEEK_ROWS.flatMap(({ metric, label }): WeekRow[] => {
    const row = table.rows.find(item => item.metric === metric)
    if (row === undefined) return []
    return [{ metric, label, cells: columns.map(column => cellText(row.values[column.id], row.kind, column.missing)), combined: cellText(row.combined, row.kind) }]
  })
  return { columns, rows }
}

/** @returns the first day the journals hold data, when it falls inside the range. */
export function journalStart(facts: readonly Pick<StatFacts, 'journalFrom'>[], range: RecapRange): number | undefined {
  const days = facts.flatMap(fact => (fact.journalFrom === undefined ? [] : [fact.journalFrom]))
  if (days.length === 0) return undefined
  const day = Math.min(...days)
  return day >= range.from && day <= range.to ? day : undefined
}
