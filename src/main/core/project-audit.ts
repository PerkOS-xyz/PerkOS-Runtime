import { queryAll } from './logs-query'
import type { LogEntry, LogComputer, JournalFile } from '../../shared/logs'
import type { Context } from '@deepseek-ai/cordis'
import type { Op } from './oplog'
import { projectScope } from './board'
import type {} from './projects'
import type {} from './log'

/** The task fields the board history in the export is made from. */
const HISTORY_FIELDS = ['createdAt', 'status', 'dispatchState', 'pr']

type Entry = { at: string; event: string; source: string; computer: string; [key: string]: unknown }

/** Explicit projections keep prompts, diffs and credentials out of the export. */
export async function projectAudit(ctx: Context, projectId: string) {
  const project = ctx.projects.project(projectId)
  if (!project) throw new Error('That project no longer exists.')
  const self = ctx.nodes.self()
  const scope = projectScope(projectId)
  // The task history, compacted changes included: the live log alone loses changes older than a month.
  const ops: Op[] = ctx.oplog.taskHistory(scope, HISTORY_FIELDS)
  // Every computer that ever wrote to the project, also one whose changes were all compacted.
  const computers = new Set([self.id, ...Object.keys(ctx.oplog.vector(scope)), ...ops.map(op => op.node)])
  for (const seat of project.team ?? []) computers.add(seat.nodeId)
  const reviews = ctx.projects.reviewSummaries(projectId)
  for (const review of reviews) computers.add(review.nodeId)
  for (const node of ctx.nodes.list()) computers.add(node.id)
  for (const task of ctx.projects.board(projectId)) if (task.ownerNode) computers.add(task.ownerNode)
  const journal: LogEntry[] = []
  const statuses: LogComputer[] = []
  const files = new Map<string, JournalFile & { computer: string }>()
  let cursor: string | null = null
  do {
    const page = await queryAll(ctx, { projectId, manifest: true, limit: 2000, cursor }, [...computers])
    journal.push(...page.entries)
    for (const computer of page.computers) {
      const index = statuses.findIndex(previous => previous.id === computer.id)
      if (index < 0) statuses.push(computer)
      else if (!computer.answered) statuses[index] = computer
    }
    for (const file of page.files ?? []) files.set(file.computer + file.file, file)
    cursor = page.cursor
  } while (cursor)
  const tasks = ctx.projects.board(projectId).map(task => {
    const entries: Entry[] = []
    const history = ops.filter(op => op.entity === 'task' && op.entityId === task.id)
    for (const op of history) {
      const event = op.field === 'createdAt' ? 'created' : op.field === 'status' ? ({ 'In progress': 'started', Review: 'finished', Done: 'done' } as Record<string, string>)[String(op.value)] : op.field === 'dispatchState' && op.value === 'awaiting_merge' ? 'approved' : op.field === 'pr' && typeof op.value === 'string' ? 'pull request opened' : undefined
      if (event) entries.push({ at: op.at, event, source: 'board history', computer: op.node, field: op.field, value: op.value })
    }
    for (const r of reviews.filter(r => r.taskId === task.id)) {
      const starts = r.starts ?? (r.startedAt === undefined ? [] : [r.startedAt])
      entries.push({ at: new Date(r.createdAt).toISOString(), event: 'review attempt', source: 'review record', computer: r.nodeId, id: r.id, reviewer: r.agentName, starts, end: r.finishedAt ?? null, seconds: r.finishedAt !== undefined && starts.length ? (r.finishedAt - starts[starts.length - 1]!) / 1000 : null, result: r.state, reason: r.note, tree: r.tree ?? null, deadline: r.deadlineMs ?? null })
    }
    const events: Record<string, string> = { 'task.created': 'created', 'task.started': 'started', 'task.finished': 'finished', 'task.approved': 'approved', 'task.pr_merged': 'merged', 'task.sent_back': 'sent back', 'task.stopped': 'stopped', 'task.done': 'done', 'task.edited': 'edited' }
    for (const line of journal.filter(line => line.projectId === projectId && line.taskId === task.id)) {
      const event = events[line.event]
      if (!event) continue
      const data = typeof line.data === 'object' && line.data !== null ? line.data as Record<string, unknown> : {}
      const entry: Entry = { at: line.ts, event, source: 'journal', computer: line.nodeId, by: line.by }
      if (event === 'merged') { entry.mergedAt = data['mergedAt'] ?? null; entry.mergedBy = data['mergedBy'] ?? null }
      if (event === 'sent back') {
        entry.note = typeof data['note'] === 'string' ? data['note'].slice(0, 200) : null
      }
      if (event === 'edited') entry.files = Array.isArray(data['files']) ? data['files'].filter(path => typeof path === 'string') : []
      entries.push(entry)
    }
    entries.sort((a, b) => a.at.localeCompare(b.at))
    return { code: task.code, name: task.name, entries }
  })
  return { project: { id: project.id, name: project.name }, exportedAt: new Date().toISOString(), computer: { id: self.id, name: self.name }, journalsRead: [...files.values()].filter(file => statuses.find(node => node.id === file.computer)?.answered), journalsNotRead: statuses.filter(node => !node.answered).map(node => ({ computer: node.id, reason: node.error })), tasks }
}
