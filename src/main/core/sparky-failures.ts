import type { Context } from '@deepseek-ai/cordis'
import type { CoordinationMessage, NodeView, Project, Task } from '../../shared/contract'
import { COMPUTER_OFFLINE_MS } from '../../shared/computer-watch'
import type { Asking } from '../../shared/initiator'
import type { LogEntry } from '../../shared/logs'
import { BY_HAND_EVENTS, HANDED_EVENTS, REPAIRED_EVENTS, repairStepOf, selfRepairLine, selfRepairScore } from '../../shared/self-repair'
import { settledBy } from '../../shared/sparky-notes'
import { causeOf, ROUTER_TAKEOVER_NOTICE_PREFIX } from './health'
import { queryAll } from './logs-query'

/** The current evidence for a notice, checked at the point Sparky uses it. */
export function verifyNotice(message: CoordinationMessage, tasks: readonly Task[], computers: readonly Pick<NodeView, 'name' | 'lastSeenAt' | 'state'>[], here: string, now: number): CoordinationMessage | undefined {
  if (message.to !== 'person' || message.ok === true) return undefined
  // Health posts the takeover to chat as news, outside the notices that need attention.
  if (message.key?.startsWith(ROUTER_TAKEOVER_NOTICE_PREFIX)) return undefined
  const unconfirmed = (text: string): CoordinationMessage => {
    const { action: _action, detail: _detail, taskId: _taskId, ...notice } = message
    return { ...notice, text }
  }
  if (message.taskId !== undefined) {
    const find = (id: string) => tasks.find(task => task.id === id)
    const task = find(message.taskId)
    if (task === undefined) return unconfirmed('I could not check whether this task still needs attention.')
    if (settledBy(message, find) !== undefined) return undefined
    if (message.action?.kind !== 'accept-rule' && message.action?.kind !== 'drop-wait') {
      if ((task.statusAt ?? 0) > message.ts) return undefined
      if (task.updatedAt > message.ts && (task.status === 'In progress' || task.dispatchState === 'working'
        || task.dispatchState === 'queued' || (message.review === true && !task.reviewNotice))) return undefined
    }
    return message
  }

  // Older notices have only the target name in their text. The sender may be a different computer.
  const name = /^(.+?) (?:has not answered for |has been offline for |is not answering\b)/i.exec(message.text)?.[1]
  if (name === undefined) return message
  const matches = computers.filter(node => node.name === name)
  if (matches.length === 0 && name === here) return undefined
  const node = matches.length === 1 && name !== here ? matches[0] : undefined
  if (node?.state === 'online') return undefined
  const seen = node?.lastSeenAt
  if (seen === undefined || !Number.isFinite(seen)) return unconfirmed(`I could not check whether ${name} is answering.`)
  if (seen > message.ts || now - seen < COMPUTER_OFFLINE_MS) return undefined
  return message
}

const EVENTS = ['merge.blocked', 'review.failed', 'review.not_started', 'check.finished', 'merge.checks_failed', 'merge.checks_without',
  ...BY_HAND_EVENTS, ...HANDED_EVENTS, ...REPAIRED_EVENTS, 'coordination.settled']

export async function sparkyFailures(ctx: Context, project: Project, asking: Asking | null, messages: readonly CoordinationMessage[], signal?: AbortSignal): Promise<{ text: string; entries: LogEntry[] }> {
  const from = Date.now() - 86_400_000
  const evidenceFrom = messages.reduce((oldest, message) => mergeHealthLabels(message) === undefined
    ? oldest : Math.min(oldest, message.ts), from)
  const entries: LogEntry[] = []
  const linked = ctx.nodes.list()
  const reachable = asking === null ? [] : linked.filter(node => node.state === 'online')
  const missing = new Set(linked.filter(node => !reachable.includes(node)).map(node => node.name))
  const targets = [ctx.nodes.self().id, ...reachable.map(node => node.id)]
  let cursor: string | null = null
  for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
    signal?.throwIfAborted()
    const page = await queryAll(ctx, {
      projectId: project.id, from: new Date(evidenceFrom).toISOString(), eventPrefixes: EVENTS, cursor, limit: 2000,
    }, targets, asking ?? undefined, signal)
    signal?.throwIfAborted()
    entries.push(...page.entries.filter(entry => entry.projectId === project.id))
    for (const computer of page.computers) if (!computer.answered) missing.add(computer.name)
    cursor = page.cursor
    if (cursor === null) break
  }
  return { entries, text: [
    failureText(project, entries, { from, to: Date.now() }),
    missing.size ? 'Journal unavailable on: ' + [...missing].join(', ') : '',
    cursor === null ? '' : 'Journal results are partial because the read reached its page limit.',
  ].filter(Boolean).join('\n') }
}

function mergeHealthLabels(message: CoordinationMessage): string[] | undefined {
  const prefix = 'Merge checks fail without the change on ' + message.fromName + ': '
  if (message.ok === true || message.taskId !== undefined || message.key === undefined || !message.text.startsWith(prefix)) return undefined
  return (message.text.slice(prefix.length).split(': ', 1)[0] ?? '').split(', ').filter(Boolean)
}

export function currentHealthNotes(messages: CoordinationMessage[], entries: readonly LogEntry[]): CoordinationMessage[] {
  return messages.filter(message => {
    const labels = mergeHealthLabels(message)
    if (labels === undefined) return true
    const evidence = entries.filter(entry => entry.nodeId === message.from && Date.parse(entry.ts) >= message.ts)
    const latest = (matches: (entry: LogEntry) => boolean) =>
      evidence.reduce<LogEntry | undefined>((found, entry) =>
        matches(entry) && (found === undefined || entry.ts > found.ts) ? entry : found, undefined)
    const base = latest(entry => (entry.event === 'merge.checks_without' || entry.event === 'merge.checks_back') && dataOf(entry).key === message.key)
    const recordedChecks = base === undefined ? undefined : dataOf(base).checks
    const checks = Array.isArray(recordedChecks) && recordedChecks.every(label => typeof label === 'string') ? recordedChecks : labels
    const cutoff = Math.max(message.ts, base === undefined ? 0 : Date.parse(base.ts))
    const results = checks.map(label => latest(entry => {
      const data = dataOf(entry)
      return entry.event === 'check.finished' && data.phase === 'merge' && data.reused !== true
        && data.label === label.slice(0, 60) && (data.status === 'failed' || data.status === 'passed')
        && Date.parse(entry.ts) > cutoff
    }))
    if (results.some(entry => entry !== undefined && dataOf(entry).status === 'failed')) return true
    if (base?.event === 'merge.checks_back' && Date.parse(base.ts) > message.ts) return false
    return results.length === 0 || results.some(entry => entry === undefined)
  })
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
