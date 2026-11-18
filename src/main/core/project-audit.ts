import type { Context } from '@deepseek-ai/cordis'
import type { Op } from './oplog'
import { projectScope } from './board'
import type {} from './projects'
import { queryAll } from './logs-query'
import type { LogEntry } from '../../shared/logs'

type Entry = { at: string; event: string; source: string; computer: string; [key: string]: unknown }

/** Explicit projections keep prompts, diffs and credentials out of the export. */
export async function projectAudit(ctx: Context, projectId: string) {
  const project = ctx.projects.project(projectId)
  if (!project) throw new Error('That project no longer exists.')
  const self = ctx.nodes.self()
  const ops: Op[] = []
  const vector: Record<string, number> = {}
  for (;;) {
    const batch = ctx.oplog.since(projectScope(projectId), vector)
    if (!batch.length) break
    ops.push(...batch)
    for (const op of batch) vector[op.node] = Math.max(vector[op.node] ?? 0, op.seq)
  }
  const computers = new Set([self.id, ...ctx.nodes.list().map(node => node.id), ...ops.map(op => op.node)])
  for (const seat of project.team ?? []) computers.add(seat.nodeId)
  const reviews = ctx.projects.reviewSummaries(projectId)
  for (const review of reviews) computers.add(review.nodeId)
  const board = ctx.projects.board(projectId)
  for (const task of board) if (task.ownerNode) computers.add(task.ownerNode)
  const journal = new Map<string, LogEntry[]>()
  const unread = new Map<string, string>()
  const filter = { projectId, eventPrefix: 'task.', limit: 2000 }
  const read = await queryAll(ctx, filter, [...computers], undefined, true)
  let page = read
  for (;;) {
    for (const computer of page.computers) if (!computer.answered) unread.set(computer.id, computer.error ?? 'Journal unavailable')
    for (const line of page.entries) {
      if (line.projectId !== projectId || !line.taskId) continue
      const entries = journal.get(line.taskId) ?? []
      entries.push(line)
      journal.set(line.taskId, entries)
    }
    if (!page.cursor) break
    page = await queryAll(ctx, { ...filter, cursor: page.cursor }, [...computers])
  }
  const tasks = board.map(task => {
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
    const events: Record<string, string> = { 'task.created': 'created', 'task.started': 'started', 'task.finished': 'finished', 'task.approved': 'approved', 'task.pr_merged': 'merged', 'task.sent_back': 'sent back', 'task.stopped': 'stopped', 'task.done': 'done' }
    for (const line of journal.get(task.id) ?? []) {
      const event = events[line.event]
      if (!event) continue
      const data = typeof line.data === 'object' && line.data !== null ? line.data as Record<string, unknown> : {}
      const entry: Entry = { at: line.ts, event, source: 'journal', computer: line.nodeId, by: line.by ?? null }
      if (event === 'merged') { entry.mergedAt = data['mergedAt'] ?? null; entry.mergedBy = data['mergedBy'] ?? null }
      if (event === 'sent back') {
        entry.note = typeof data['note'] === 'string' ? data['note'].slice(0, 200) : null
      }
      entries.push(entry)
    }
    entries.sort((a, b) => a.at.localeCompare(b.at))
    return { code: task.code, name: task.name, entries }
  })
  return { project: { id: project.id, name: project.name }, exportedAt: new Date().toISOString(), computer: { id: self.id, name: self.name }, journalsRead: read.files, journalsNotRead: [...unread].map(([computer, reason]) => ({ computer, reason })), tasks }
}
