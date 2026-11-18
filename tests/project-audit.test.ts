import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { projectAudit } from '../src/main/core/project-audit'
import type { LogEntry } from '../src/main/core/log'
import { createApi } from '../src/main/api'

function fixture() {
  const at = (n: number) => new Date(n * 1000).toISOString()
  const ops = ['createdAt', 'status', 'status', 'dispatchState', 'pr', 'status'].map((field, i) => ({ node: 'local', seq: i + 1, entity: 'task', entityId: 't', field, value: [1000, 'In progress', 'Review', 'awaiting_merge', 'https://example/pr/1', 'Done'][i], at: at(i + 1) }))
  const entries: Partial<LogEntry>[] = [
    { ts: at(4), event: 'task.approved', by: 'person:Original Device' },
    { ts: at(5), event: 'task.pr_merged', by: null, data: { mergedAt: at(5), mergedBy: 'OriginalAccount', secret: 'excluded' } },
    { ts: at(6), event: 'task.done', by: 'node:original:person' },
  ].map(entry => ({ ...entry, projectId: 'p', taskId: 't', nodeId: 'local' }))
  const log = { query: async () => ({ entries, truncated: false, cursor: null }), auditFiles: async () => [{ file: '1970-01-01.jsonl', firstTime: at(4), lastTime: at(6) }] }
  const ctx = {
    nodes: { self: () => ({ id: 'local', name: 'This computer' }), list: () => [{ id: 'remote', name: 'Studio' }], call: vi.fn().mockRejectedValue(new Error('Offline')) },
    projects: {
      project: () => ({ id: 'p', name: 'Project' }),
      board: () => [{ id: 't', code: 'P-1', name: 'Task', ownerNode: 'remote', prompt: 'excluded prompt' }],
      reviewSummaries: () => [1, 2].map(n => ({ id: `r${n}`, taskId: 't', nodeId: 'local', agentName: 'Reviewer', createdAt: 2100 + n * 100, starts: [2200 + n, 2300 + n], finishedAt: 2500 + n, state: n === 1 ? 'sent back' : 'approved', note: 'reason', tree: 'tree', deadlineMs: 90000, prompt: 'excluded prompt', diff: 'excluded diff' })),
    },
    oplog: { since: (_scope: string, vector: Record<string, number>) => vector.local ? [] : ops },
    get: (key: string) => key === 'log' ? log : undefined,
  } as unknown as Context
  return { ctx, at, entries, ops }
}

it('exports ordered task history, both complete review attempts, exact actors and source provenance', async () => {
  const { ctx, at } = fixture()
  const audit = await projectAudit(ctx, 'p')
  const entries = audit.tasks[0]!.entries
  expect(entries.map(e => e.at)).toEqual(entries.map(e => e.at).sort())
  expect(entries.map(e => e.event)).toEqual(['created', 'started', 'review attempt', 'review attempt', 'finished', 'approved', 'approved', 'pull request opened', 'merged', 'done', 'done'])
  expect(entries.every(e => ['board history', 'review record', 'journal'].includes(e.source))).toBe(true)
  expect(entries.filter(e => e.event === 'review attempt')).toMatchObject([{ id: 'r1', starts: [2201, 2301], end: 2501, seconds: 0.2, result: 'sent back', reason: 'reason', tree: 'tree', deadline: 90000 }, { id: 'r2', result: 'approved' }])
  expect(entries.find(e => e.event === 'approved' && e.source === 'journal')?.by).toBe('person:Original Device')
  expect(entries.find(e => e.event === 'merged')).toMatchObject({ mergedAt: at(5), mergedBy: 'OriginalAccount' })
  expect(audit.journalsRead).toEqual([{ computer: 'local', file: '1970-01-01.jsonl', firstTime: at(4), lastTime: at(6) }])
  expect(JSON.stringify(audit)).not.toMatch(/excluded|prompt|diff|secret/)
})

it('names a task owner whose journal could not be reached', async () => {
  const { ctx } = fixture()
  expect((await projectAudit(ctx, 'p')).journalsNotRead).toContainEqual({ computer: 'remote', reason: 'Offline' })
})

it('names an unread local journal instead of silently claiming it was read', async () => {
  const { ctx } = fixture()
  vi.spyOn(ctx, 'get').mockReturnValue({ query: async () => ({ entries: [], truncated: false, cursor: null }), auditFiles: () => { throw new Error('Cannot read journal 1970-01-01.jsonl') } } as never)
  const audit = await projectAudit(ctx, 'p')
  expect(audit.journalsRead).toEqual([])
  expect(audit.journalsNotRead).toContainEqual({ computer: 'local', reason: 'Cannot read journal 1970-01-01.jsonl' })
})

it('reads every page of board history', async () => {
  const { ctx } = fixture()
  const since = ctx.oplog.since
  const all = since('project:p', {})
  vi.spyOn(ctx.oplog, 'since').mockImplementation((_scope, vector) => all.filter(op => op.seq > (vector.local ?? 0)).slice(0, 1))
  expect((await projectAudit(ctx, 'p')).tasks[0]!.entries.filter(e => e.source === 'board history')).toHaveLength(all.length)
})

it('refuses export outside the app window before accessing project data or saving', async () => {
  const saveAudit = vi.fn()
  const { handlers } = createApi({} as Context, { local: false, pickFolder: async () => undefined, openExternal: async () => {}, saveAudit })
  await expect(Promise.resolve().then(() => handlers['projects.exportAudit']!('p'))).rejects.toThrow('Do this in PerkOS Runtime')
  expect(saveAudit).not.toHaveBeenCalled()
})

it('keeps sent-back notes from their own journal events and includes stopped events', async () => {
  const { ctx, at, entries, ops } = fixture()
  const note = 'Event note '.repeat(30)
  ops.push({ node: 'local', seq: 7, entity: 'task', entityId: 't', field: 'feedback', value: 'Unrelated board feedback', at: at(6) })
  entries.push(
    { ts: at(7), event: 'task.sent_back', by: 'person:Exact actor', data: { note }, projectId: 'p', taskId: 't', nodeId: 'local' },
    { ts: at(8), event: 'task.stopped', by: 'node:Exact computer', projectId: 'p', taskId: 't', nodeId: 'local' },
    { ts: at(9), event: 'task.sent_back', by: null, projectId: 'p', taskId: 't', nodeId: 'local' },
  )
  const exported = (await projectAudit(ctx, 'p')).tasks[0]!.entries
  expect(exported.slice(-3)).toEqual([
    { at: at(7), event: 'sent back', source: 'journal', computer: 'local', by: 'person:Exact actor', note: note.slice(0, 200) },
    { at: at(8), event: 'stopped', source: 'journal', computer: 'local', by: 'node:Exact computer' },
    { at: at(9), event: 'sent back', source: 'journal', computer: 'local', by: null, note: null },
  ])
  expect(exported.at(-3)?.note).toHaveLength(200)
})

it('preserves coordinator names in the audit journal', async () => {
  const { ctx, entries } = fixture()
  entries[0]!.by = 'coordinator:Helper'
  expect((await projectAudit(ctx, 'p')).tasks[0]!.entries.find(entry => entry.source === 'journal' && entry.event === 'approved')?.by).toBe('coordinator:Helper')
})


it('reads the linked journal and its manifest through the audit export handler', async () => {
  const { ctx, at } = fixture()
  vi.mocked(ctx.nodes.call).mockResolvedValue({
    entries: [{ ts: at(8), event: 'task.stopped', projectId: 'p', taskId: 't', nodeId: 'remote' }],
    truncated: false, cursor: null, files: [{ file: '1970-01-01.jsonl', firstTime: at(8), lastTime: at(8) }],
  })
  const saveAudit = vi.fn().mockResolvedValue(true)
  const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {}, saveAudit })
  await expect(handlers['projects.exportAudit']!('p')).resolves.toBe(true)
  expect(ctx.nodes.call).toHaveBeenCalledWith('remote', 'logs.query', expect.any(Array), expect.any(Object))
  const saved = JSON.parse(saveAudit.mock.calls[0]![1])
  expect(saved.journalsNotRead).toEqual([])
  expect(saved.journalsRead).toContainEqual(expect.objectContaining({ computer: 'remote' }))
  expect(saved.tasks[0].entries).toContainEqual(expect.objectContaining({ event: 'stopped', computer: 'remote' }))
})
