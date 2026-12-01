import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { projectAudit } from '../src/main/core/project-audit'
import type { LogEntry } from '../src/main/core/log'
import { createApi } from '../src/main/api'
import { openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'

function fixture() {
  const at = (n: number) => new Date(n * 1000).toISOString()
  const ops = ['createdAt', 'status', 'status', 'dispatchState', 'pr', 'status'].map((field, i) => ({ node: 'local', seq: i + 1, entity: 'task', entityId: 't', field, value: [1000, 'In progress', 'Review', 'awaiting_merge', 'https://example/pr/1', 'Done'][i], at: at(i + 1) }))
  const entries: Partial<LogEntry>[] = [
    { ts: at(4), event: 'task.approved', by: 'person:Original Device' },
    { ts: at(5), event: 'task.pr_merged', by: null, data: { mergedAt: at(5), mergedBy: 'OriginalAccount', secret: 'excluded' } },
    { ts: at(6), event: 'task.done', by: 'node:original:person' },
  ].map(entry => ({ ...entry, projectId: 'p', taskId: 't', nodeId: 'local' }))
  const log = { query: async () => ({ entries, positions: entries.map(() => '1970-01-01.jsonl:0'), start: '1970-01-01.jsonl:100', cursor: null, truncated: false }), auditFiles: async () => [{ file: '1970-01-01.jsonl', firstTime: at(4), lastTime: at(6) }] }
  const ctx = {
    nodes: { self: () => ({ id: 'local', name: 'This computer' }), list: () => [], call: async () => { throw new Error('Offline') } },
    projects: {
      project: () => ({ id: 'p', name: 'Project' }),
      board: () => [{ id: 't', code: 'P-1', name: 'Task', ownerNode: 'remote', prompt: 'excluded prompt' }],
      reviewSummaries: () => [1, 2].map(n => ({ id: `r${n}`, taskId: 't', nodeId: 'local', agentName: 'Reviewer', createdAt: 2100 + n * 100, starts: [2200 + n, 2300 + n], finishedAt: 2500 + n, state: n === 1 ? 'sent back' : 'approved', note: 'reason', tree: 'tree', deadlineMs: 90000, prompt: 'excluded prompt', diff: 'excluded diff' })),
    },
    oplog: { taskHistory: () => ops, vector: () => ({ local: ops.length }) },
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

it('names an offline task owner with its journal error', async () => {
  const { ctx } = fixture()
  expect((await projectAudit(ctx, 'p')).journalsNotRead).toContainEqual({ computer: 'remote', reason: 'Offline' })
})

it('reads linked journal entries and manifests and preserves offline errors', async () => {
  const { ctx, at } = fixture()
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'remote', name: 'Remote' }, { id: 'offline', name: 'Offline' }] as never)
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async id => {
    if (id === 'offline') throw new Error('Computer is offline')
    return { entries: [{ ts: at(8), event: 'task.stopped', projectId: 'p', taskId: 't', nodeId: 'remote', by: null }], positions: ['1970-01-01.jsonl:0'], start: '1970-01-01.jsonl:100', cursor: null, truncated: false, files: [{ file: '1970-01-01.jsonl', firstTime: at(8), lastTime: at(8) }] }
  })
  const audit = await projectAudit(ctx, 'p')
  expect(call).toHaveBeenCalledWith('remote', 'logs.query', [expect.objectContaining({ manifest: true, positions: true })], expect.anything())
  expect(audit.journalsRead).toContainEqual({ computer: 'remote', file: '1970-01-01.jsonl', firstTime: at(8), lastTime: at(8) })
  expect(audit.tasks[0]!.entries).toContainEqual({ at: at(8), event: 'stopped', source: 'journal', computer: 'remote', by: null })
  expect(audit.journalsNotRead).toEqual([{ computer: 'offline', reason: 'Computer is offline' }])
})

it('names an unread local journal instead of silently claiming it was read', async () => {
  const { ctx } = fixture()
  vi.spyOn(ctx, 'get').mockReturnValue({ query: async () => { throw new Error('Cannot read journal damaged.jsonl') } } as never)
  const audit = await projectAudit(ctx, 'p')
  expect(audit.journalsRead).toEqual([])
  expect(audit.journalsNotRead).toContainEqual({ computer: 'local', reason: 'Cannot read journal damaged.jsonl' })
})

it('keeps task history that was compacted out of the live log', async () => {
  const { ctx } = fixture()
  using database = openDatabase(':memory:')
  const log = new OpLog(database, 'local', transactor(database))
  const now = Date.now()
  vi.setSystemTime(now - 40 * 24 * 60 * 60_000)
  log.write('project:p', 'task', 't', { createdAt: 1000, status: 'In progress', prompt: 'excluded prompt' })
  vi.useRealTimers()
  log.write('project:p', 'task', 't', { status: 'Review' })
  expect(await log.compact(now, () => [])).toBe(3)
  expect(log.since('project:p', {}).map(op => op.field)).toEqual(['status'])
  ;(ctx as unknown as { oplog: unknown }).oplog = log
  const history = (await projectAudit(ctx, 'p')).tasks[0]!.entries.filter(e => e.source === 'board history')
  expect(history.map(e => e.event)).toEqual(['created', 'started', 'finished'])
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
