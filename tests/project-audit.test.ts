import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { projectAudit } from '../src/main/core/project-audit'
import { createApi } from '../src/main/api'

function fixture() {
  const at = (n: number) => new Date(n * 1000).toISOString()
  const ops = ['createdAt', 'status', 'status', 'dispatchState', 'pr', 'status'].map((field, i) => ({ node: 'local', seq: i + 1, entity: 'task', entityId: 't', field, value: [1000, 'In progress', 'Review', 'awaiting_merge', 'https://example/pr/1', 'Done'][i], at: at(i + 1) }))
  const entries = [
    { ts: at(4), event: 'task.approved', by: 'person:Original Device' },
    { ts: at(5), event: 'task.pr_merged', by: null, data: { mergedAt: at(5), mergedBy: 'OriginalAccount', secret: 'excluded' } },
    { ts: at(6), event: 'task.done', by: 'node:original:person' },
  ].map(entry => ({ ...entry, projectId: 'p', taskId: 't', nodeId: 'local' }))
  const log = { audit: () => ({ entries, files: [{ file: '1970-01-01.jsonl', firstTime: at(4), lastTime: at(6) }] }) }
  const ctx = {
    nodes: { self: () => ({ id: 'local', name: 'This computer' }) },
    projects: {
      project: () => ({ id: 'p', name: 'Project' }),
      board: () => [{ id: 't', code: 'P-1', name: 'Task', ownerNode: 'remote', prompt: 'excluded prompt' }],
      reviews: () => [1, 2].map(n => ({ id: `r${n}`, taskId: 't', nodeId: 'local', agentName: 'Reviewer', createdAt: 2100 + n * 100, starts: [2200 + n, 2300 + n], finishedAt: 2500 + n, state: n === 1 ? 'sent back' : 'approved', note: 'reason', tree: 'tree', deadlineMs: 90000, prompt: 'excluded prompt', diff: 'excluded diff' })),
    },
    oplog: { since: (_scope: string, vector: Record<string, number>) => vector.local ? [] : ops },
    get: (key: string) => key === 'log' ? log : undefined,
  } as unknown as Context
  return { ctx, at }
}

it('exports ordered task history, both complete review attempts, exact actors and source provenance', () => {
  const { ctx, at } = fixture()
  const audit = projectAudit(ctx, 'p')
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

it('names a task owner whose journal lives on another computer', () => {
  const { ctx } = fixture()
  expect(projectAudit(ctx, 'p').journalsNotRead).toContainEqual({ computer: 'remote', reason: 'Journal lives on another computer' })
})

it('names an unread local journal instead of silently claiming it was read', () => {
  const { ctx } = fixture()
  vi.spyOn(ctx, 'get').mockReturnValue({ audit: () => { throw new Error('unreadable') } } as never)
  const audit = projectAudit(ctx, 'p')
  expect(audit.journalsRead).toEqual([])
  expect(audit.journalsNotRead).toContainEqual({ computer: 'local', reason: 'Journal unavailable' })
})

it('reads every page of board history', () => {
  const { ctx } = fixture()
  const since = ctx.oplog.since
  const all = since('project:p', {})
  vi.spyOn(ctx.oplog, 'since').mockImplementation((_scope, vector) => all.filter(op => op.seq > (vector.local ?? 0)).slice(0, 1))
  expect(projectAudit(ctx, 'p').tasks[0]!.entries.filter(e => e.source === 'board history')).toHaveLength(all.length)
})

it('refuses export outside the app window before accessing project data or saving', async () => {
  const saveAudit = vi.fn()
  const { handlers } = createApi({} as Context, { local: false, pickFolder: async () => undefined, openExternal: async () => {}, saveAudit })
  expect(() => handlers['projects.exportAudit']!('p')).toThrow()
  expect(saveAudit).not.toHaveBeenCalled()
})
