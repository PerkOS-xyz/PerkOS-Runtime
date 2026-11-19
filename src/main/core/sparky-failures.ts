import type { Context } from '@deepseek-ai/cordis'
import type { Project } from '../../shared/contract'
import type { Asking } from '../../shared/initiator'
import type { LogEntry } from '../../shared/logs'
import { BY_HAND_EVENTS, HANDED_EVENTS, REPAIRED_EVENTS, repairStepOf, selfRepairLine, selfRepairScore } from '../../shared/self-repair'
import { causeOf } from './health'
import { queryAll } from './logs-query'

const EVENTS = ['merge.blocked', 'review.failed', 'review.not_started', 'check.finished', 'merge.checks_failed',
  ...BY_HAND_EVENTS, ...HANDED_EVENTS, ...REPAIRED_EVENTS, 'coordination.settled']

export async function sparkyFailures(ctx: Context, project: Project, asking: Asking | null, signal?: AbortSignal): Promise<string> {
  const from = Date.now() - 86_400_000
  const entries: LogEntry[] = []
  const linked = ctx.nodes.list()
  const reachable = asking === null ? [] : linked.filter(node => node.state === 'online')
  const missing = new Set(linked.filter(node => !reachable.includes(node)).map(node => node.name))
  const targets = [ctx.nodes.self().id, ...reachable.map(node => node.id)]
  let cursor: string | null = null
  for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
    signal?.throwIfAborted()
    const page = await queryAll(ctx, {
      projectId: project.id, from: new Date(from).toISOString(), eventPrefixes: EVENTS, cursor, limit: 2000,
    }, targets, asking ?? undefined, signal)
    signal?.throwIfAborted()
    entries.push(...page.entries)
    for (const computer of page.computers) if (!computer.answered) missing.add(computer.name)
    cursor = page.cursor
    if (cursor === null) break
  }
  return [
    failureText(project, entries, { from, to: Date.now() }),
    missing.size ? 'Journal unavailable on: ' + [...missing].join(', ') : '',
    cursor === null ? '' : 'Journal results are partial because the read reached its page limit.',
  ].filter(Boolean).join('\n')
}

interface Count { count: number; tasks: Set<string> }

function dataOf(entry: LogEntry): Record<string, unknown> {
  return typeof entry.data === 'object' && entry.data !== null ? entry.data as Record<string, unknown> : {}
}

function reasonOf(entry: LogEntry): string {
  const data = dataOf(entry)
  const detail = typeof data.reason === 'string' ? data.reason : typeof data.message === 'string' ? data.message : ''
  return detail || entry.msg || (typeof entry.data === 'string' ? entry.data : '')
}

function failureKey(entry: LogEntry, event: string, time: string): string {
  return JSON.stringify([entry.nodeId, entry.taskId, entry.attemptId, entry.reviewId, event, time])
}

function add(rows: Map<string, Count>, reason: string, count: number, task: string | undefined, oncePerTask = false): void {
  const row = rows.get(reason) ?? { count: 0, tasks: new Set<string>() }
  if (!oncePerTask || task === undefined || !row.tasks.has(task)) row.count += count
  if (task) row.tasks.add(task)
  rows.set(reason, row)
}

function failureText(project: Project, entries: readonly LogEntry[], range: { from: number; to: number }): string {
  const merges = new Map<string, Count>()
  const reviews = new Map<string, Count>()
  const tests = new Map<string, Count>()
  const repairs = []
  const taskCodes = new Map<string, string>()
  const originalReasons = new Map(entries.filter(entry => entry.event === 'merge.blocked')
    .map(entry => [failureKey(entry, entry.event, entry.ts), reasonOf(entry)]))
  let crossesCutoff = false
  for (const entry of entries) {
    const data = dataOf(entry)
    const repeated = entry.event.endsWith('.repeated')
    const at = Date.parse(repeated && typeof data.lastAt === 'string' ? data.lastAt : entry.ts)
    if (entry.projectId !== project.id || at < range.from || at > range.to) continue
    const count = repeated ? typeof data.count === 'number' && data.count > 0 ? data.count : 0 : 1
    const task = entry.taskId || entry.taskCode || undefined
    if (entry.taskId && entry.taskCode) taskCodes.set(entry.taskId, entry.taskCode)
    if (count && /^(merge\.blocked|review\.(failed|not_started))(\.repeated)?$/.test(entry.event)) {
      const firstAt = repeated && typeof data.firstAt === 'string' ? data.firstAt : undefined
      if (firstAt !== undefined && Date.parse(firstAt) < range.from) crossesCutoff = true
      // Older merge summaries left the message blank when the original reason was only in data.
      const original = entry.event === 'merge.blocked.repeated' && firstAt !== undefined
        ? originalReasons.get(failureKey(entry, 'merge.blocked', firstAt)) : undefined
      const reason = causeOf(reasonOf(entry) || original || '') || 'reason not recorded'
      add(entry.event.startsWith('merge.') ? merges : reviews, reason, count, task)
    }
    if (task && (entry.event === 'merge.checks_failed' || (entry.event === 'check.finished' && data.status === 'failed'))) {
      const own = new Set(Array.isArray(data.ownFailedFiles) ? data.ownFailedFiles : [])
      for (const file of Array.isArray(data.untouchedFailedFiles) ? data.untouchedFailedFiles : []) {
        if (typeof file === 'string' && file && !own.has(file)) add(tests, file, 1, task, true)
      }
    }
    const repair = repairStepOf({ ...entry })
    if (repair !== undefined) repairs.push(repair)
  }
  const lines = (rows: Map<string, Count>, unit: string, minimum = 1) => [...rows]
    .filter(([, row]) => row.count >= minimum)
    .sort(([a, x], [b, y]) => y.tasks.size - x.tasks.size || y.count - x.count || a.localeCompare(b))
    .slice(0, 8)
    .map(([reason, { count, tasks }]) => {
      const examples = [...tasks].slice(0, 4).map(task => taskCodes.get(task) ?? task).join(', ')
      const affected = tasks.size === 0 ? '' : '; ' + tasks.size + ' distinct task' + (tasks.size === 1 ? '' : 's') + ': ' + examples
      return reason.slice(0, 200) + ' (' + count + ' ' + unit + (count === 1 ? '' : 's') + affected + ')'
    })
    .join(' | ') || 'none recorded'
  const score = selfRepairScore(repairs, [project], range)[0]?.total
  return [
    'Project journal evidence from the last 24 hours:',
    'Merge blocks: ' + lines(merges, 'occurrence'),
    'Repeated review failures: ' + lines(reviews, 'occurrence', 2),
    'Untouched test files that failed: ' + lines(tests, 'affected task'),
    'Self-repair: ' + selfRepairLine(score ?? { repaired: 0, handed: 0, byHand: 0, share: 0 }),
    'Most often handed to the person: ' + (score?.topHanded.map(row => `${row.reason} (${row.count})`).join(' | ') || 'none recorded'),
    crossesCutoff ? 'Some repeat counts include a journal summary that spans the start of the 24-hour window.' : '',
  ].filter(Boolean).join('\n')
}
