import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Log } from '../src/main/core/log'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
async function setup(retention?: { days: number; bytes: number }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-log-'))
  roots.push(dataDir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Log, { dataDir, retention, now: () => new Date('2026-11-11T12:00:00Z') })
  return { ctx, dir: join(dataDir, 'logs') }
}
it('writes valid structured JSON, filters queries and flushes on disposal', async () => {
  const { ctx, dir } = await setup()
  ctx.log.write('info', 'task.started', { taskCode: 'TASK-4', runId: 'run-1' })
  ctx.log.write('error', 'review.failed', { taskCode: 'TASK-5', msg: 'Unavailable' })
  expect(ctx.log.query({ from: '2026-11-11', to: '2026-11-11', level: 'info', eventPrefix: 'task.', taskCode: 'TASK-4' })).toHaveLength(1)
  expect(ctx.log.query({ from: '2026-11-12' })).toEqual([])
  ctx.log.write('debug', 'node.online')
  await ctx.fiber.dispose()
  const entries = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(entries).toHaveLength(3)
  expect(Object.keys(entries[0]).sort()).toEqual(['ts', 'level', 'event', 'nodeId', 'computer', 'projectId', 'taskId', 'taskCode', 'runId', 'reviewId', 'pr', 'agentId', 'by', 'msg', 'data'].sort())
  expect(entries[0]).toMatchObject({ ts: '2026-11-11T12:00:00.000Z', runId: 'run-1' })
})
it('redacts nested secrets, short prompt and diff bodies, and long strings', async () => {
  const { ctx, dir } = await setup()
  const secret = 'sk-' + 'a'.repeat(30)
  ctx.log.write('info', 'task.finished', { msg: secret, data: { apiKey: 'hidden-value', nested: { authorization: 'private', note: secret, password: 'p' }, prompt: 'short prompt', diff: 'short diff', output: 'z'.repeat(1001) } })
  const entry = ctx.log.query()[0]!
  expect(entry.msg).toBe('[redacted]')
  const raw = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8')
  for (const text of [secret, 'hidden-value', 'short prompt', 'short diff', 'private', 'z'.repeat(1001)]) expect(raw).not.toContain(text)
  expect(entry.data).toMatchObject({ prompt: '[omitted: 12 characters]', diff: '[omitted: 10 characters]' })
})
it('flushes within a second', async () => {
  vi.useFakeTimers()
  const { ctx, dir } = await setup()
  ctx.log.write('info', 'task.created')
  vi.advanceTimersByTime(1000)
  expect(readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8')).toContain('task.created')
})
it('removes expired files and enforces total bytes oldest first', async () => {
  const { ctx, dir } = await setup({ days: 30, bytes: 400 })
  writeFileSync(join(dir, '2026-09-01.jsonl'), 'expired')
  writeFileSync(join(dir, '2026-11-09.jsonl'), 'a'.repeat(250))
  writeFileSync(join(dir, '2026-11-10.jsonl'), 'b'.repeat(250))
  ctx.log.flush()
  expect(readdirSync(dir)).toEqual(['2026-11-10.jsonl'])
  expect(readdirSync(dir).reduce((size, name) => size + statSync(join(dir, name)).size, 0)).toBeLessThanOrEqual(400)
})
it('contains write failures and retries pending entries', async () => {
  const { ctx, dir } = await setup()
  rmSync(dir, { recursive: true })
  writeFileSync(dir, 'not a directory')
  expect(() => { ctx.log.write('error', 'review.failed'); ctx.log.flush() }).not.toThrow()
  expect(ctx.log.query()).toEqual([])
  rmSync(dir)
  expect(ctx.log.query()).toHaveLength(1)
})
it('records task and merge transitions with searchable task identifiers', async () => {
  const { Orgs } = await import('../src/main/core/orgs')
  const { Bots } = await import('../src/main/core/bots')
  const { Projects } = await import('../src/main/core/projects')
  const { sharedData } = await import('./shared-data')
  const { ctx, dir } = await setup()
  const dataDir = join(dir, '..')
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Log transitions', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Record transitions' })
  ctx.projects.record(task.id, { status: 'Review' })
  ctx.projects.decide(task.id, { status: 'Backlog' })
  ctx.projects.record(task.id, { status: 'Review' })
  ctx.projects.record(task.id, { dispatchState: 'awaiting_merge' })
  ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: 'agent', name: 'Merger' })
  ctx.projects.recordMerge(task, { id: 'merge-1', head: 'head', pr: '1', summary: '', state: 'ready', reason: '' })
  ctx.projects.recordMerge(task, { id: 'merge-1', head: 'head', pr: '1', summary: '', state: 'blocked', reason: 'Checks pending' })
  const entries = ctx.log.query({ taskCode: task.code })
  expect(entries.map(entry => entry.event)).toEqual(['task.created', 'task.finished', 'task.sent_back', 'task.finished', 'task.approved', 'merge.prepared', 'merge.ready', 'merge.blocked'])
  expect(entries.at(-1)?.data).toEqual({ reason: 'Checks pending' })
  expect(entries.every(entry => entry.taskId === task.id && entry.nodeId === ctx.nodes.self().id)).toBe(true)
})
