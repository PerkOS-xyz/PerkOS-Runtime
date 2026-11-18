import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync, truncateSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Log } from '../src/main/core/log'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) }
})

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
async function setup(retention?: { days: number; bytes: number }, now = () => new Date('2026-11-11T12:00:00Z')) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-log-'))
  roots.push(dataDir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Log, { dataDir, retention, now })
  return { ctx, dir: join(dataDir, 'logs') }
}
it('writes valid structured JSON, filters queries and flushes on disposal', async () => {
  const { ctx, dir } = await setup()
  ctx.log.write('info', 'task.started', { taskCode: 'TASK-4', runId: 'run-1' })
  ctx.log.write('error', 'review.failed', { taskCode: 'TASK-5', msg: 'Unavailable' })
  expect((await ctx.log.query({ from: '2026-11-11', to: '2026-11-11', level: 'info', eventPrefix: 'task.', taskCode: 'TASK-4' })).entries).toHaveLength(1)
  expect((await ctx.log.query({ from: '2026-11-12' })).entries).toEqual([])
  ctx.log.write('debug', 'node.online')
  await ctx.fiber.dispose()
  const entries = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event !== 'log.sizes')
  expect(entries).toHaveLength(3)
  expect(Object.keys(entries[0]).sort()).toEqual(['ts', 'level', 'event', 'nodeId', 'computer', 'projectId', 'taskId', 'taskCode', 'runId', 'reviewId', 'pr', 'agentId', 'by', 'msg', 'data'].sort())
  expect(entries[0]).toMatchObject({ ts: '2026-11-11T12:00:00.000Z', runId: 'run-1' })
})
it('redacts nested secrets, short prompt and diff bodies, and long strings', async () => {
  const { ctx, dir } = await setup()
  const secret = 'sk-' + 'a'.repeat(30)
  ctx.log.write('info', 'task.finished', { msg: secret, data: { apiKey: 'hidden-value', nested: { authorization: 'private', note: secret, password: 'p' }, prompt: 'short prompt', diff: 'short diff', output: 'z'.repeat(1001) } })
  const entry = (await ctx.log.query({ eventPrefix: 'task.finished' })).entries[0]!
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
it('prunes at startup and once per minute, even while flushes are idle', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-11T12:00:00.000Z') })
  vi.mocked(readdirSync).mockClear()
  await setup(undefined, () => new Date())
  expect(readdirSync).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(59_000)
  expect(readdirSync).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1_000)
  expect(readdirSync).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(60_000)
  expect(readdirSync).toHaveBeenCalledTimes(3)
})

it('removes expired files and enforces total bytes oldest first', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-11T12:00:00Z') })
  const { dir } = await setup({ days: 30, bytes: 400 }, () => new Date())
  writeFileSync(join(dir, '2026-09-01.jsonl'), 'expired')
  writeFileSync(join(dir, '2026-11-09.jsonl'), 'a'.repeat(250))
  writeFileSync(join(dir, '2026-11-10.jsonl'), 'b'.repeat(250))
  vi.advanceTimersByTime(60_000)
  expect(readdirSync(dir)).toEqual(['2026-11-10.jsonl'])
  expect(readdirSync(dir).reduce((size, name) => size + statSync(join(dir, name)).size, 0)).toBeLessThanOrEqual(400)
})
it('contains write failures and retries pending entries', async () => {
  const { ctx, dir } = await setup()
  rmSync(dir, { recursive: true })
  writeFileSync(dir, 'not a directory')
  expect(() => { ctx.log.write('error', 'review.failed'); ctx.log.flush() }).not.toThrow()
  await expect(ctx.log.query()).rejects.toThrow()
  rmSync(dir)
  expect((await ctx.log.query({ eventPrefix: 'review.failed' })).entries).toHaveLength(1)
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
  const entries = (await ctx.log.query({ taskCode: task.code })).entries.reverse()
  expect(entries.map(entry => entry.event)).toEqual(['task.created', 'task.finished', 'task.sent_back', 'task.finished', 'task.approved', 'merge.prepared', 'merge.ready', 'merge.blocked'])
  expect(entries.at(-1)?.data).toEqual({ reason: 'Checks pending' })
  expect(entries.every(entry => entry.taskId === task.id && entry.nodeId === ctx.nodes.self().id)).toBe(true)
})


it('streams three days, applies every filter, skips damaged lines and resumes without duplicates', async () => {
  const { ctx, dir } = await setup()
  const start = Date.parse('2026-11-09T23:59:50.000Z')
  const source = Array.from({ length: 5000 }, (_, i) => ({
    ts: new Date(start + i * 30_000).toISOString(), level: i % 3 === 0 ? 'debug' : i % 3 === 1 ? 'warn' : 'error',
    event: ['task.started', 'review.failed', 'node.online'][i % 3], msg: i % 2 ? 'Connection lost' : 'Connection restored',
    projectId: 'p' + i % 5, taskId: 't' + i % 4, taskCode: 'TASK-' + i % 4, attemptId: 'a' + i % 7, agentId: 'agent' + i % 8,
    nodeId: 'local', computer: 'Laptop', by: null,
  }))
  // Use two dense days and a short tail across midnight.
  for (const day of [...new Set(source.map(entry => entry.ts.slice(0, 10)))]) {
    writeFileSync(join(dir, day + '.jsonl'), source.filter(entry => entry.ts.startsWith(day)).map(entry => JSON.stringify(entry)).join('\n') + '\n{damaged\n')
  }
  const query = async (filter = {}) => (await ctx.log.query(filter)).entries
  const target = source[49]!
  for (const filter of [
    { projectId: target.projectId }, { taskId: target.taskId }, { taskCode: target.taskCode },
    { attemptId: target.attemptId }, { agentId: target.agentId }, { text: target.msg.toUpperCase() },
    { task: target.taskId }, { task: target.taskCode },
  ]) {
    const [key, value] = Object.entries(filter)[0]!
    const expected = source.filter(entry => key === 'task' ? entry.taskId === value || entry.taskCode === value : key === 'text' ? entry.msg.toUpperCase() === value : entry[key as keyof typeof entry] === value).reverse().slice(0, 200)
    expect(await query(filter)).toEqual(expected)
  }
  expect(await query({ level: 'warn', eventPrefixes: ['task.', 'review.', 'node.'], limit: 2000 })).toEqual(source.filter(entry => entry.level !== 'debug').reverse().slice(0, 2000))
  expect(await query({ eventPrefixes: ['review.', 'task.'] })).toEqual(source.filter(entry => entry.event !== 'node.online').reverse().slice(0, 200))
  const from = '2026-11-09T18:59:49.000-05:00'
  const to = '2026-11-09T19:00:21.000-05:00'
  expect(await query({ from, to })).toEqual(source.slice(0, 2).reverse())
  expect((await ctx.log.query()).entries).toHaveLength(200)
  let ticked = false
  const timer = setTimeout(() => { ticked = true }, 0)
  const eventPrefixes = ['task.', 'review.', 'node.']
  const first = await ctx.log.query({ limit: 9_000, eventPrefixes })
  clearTimeout(timer)
  expect(ticked).toBe(true)
  expect(first).toMatchObject({ truncated: true, cursor: expect.any(String) })
  expect(first.entries).toHaveLength(2000)
  const second = await ctx.log.query({ cursor: first.cursor, limit: 2000, eventPrefixes })
  const third = await ctx.log.query({ cursor: second.cursor, limit: 2000, eventPrefixes })
  expect([...first.entries, ...second.entries, ...third.entries]).toEqual([...source].reverse())
  expect(third).toMatchObject({ truncated: false, cursor: null })
  await expect(ctx.log.auditFiles()).rejects.toThrow('Cannot read journal')
})

it('limits response bytes even when the line limit has not been reached', async () => {
  const { ctx, dir } = await setup()
  const data = { details: Array.from({ length: 95 }, () => 'x'.repeat(1000)) }
  const lines = Array.from({ length: 15 }, (_, i) => JSON.stringify({ ts: '2026-11-11T12:00:00Z', event: 'sample', level: 'info', msg: String(i), data }))
  writeFileSync(join(dir, '2026-11-11.jsonl'), lines.join('\n') + '\n')
  const page = await ctx.log.query({ eventPrefix: 'sample' })
  expect(page.entries).toHaveLength(10)
  expect(page.truncated).toBe(true)
  expect((await ctx.log.query({ cursor: page.cursor, eventPrefix: 'sample' })).entries.map(entry => entry.msg)).toEqual(['4', '3', '2', '1', '0'])
})

it('redacts legacy lines on read and searches the redacted message', async () => {
  const { ctx, dir } = await setup()
  const entry = { ts: '2026-11-11T12:00:00Z', event: 'sample', level: 'info', msg: 'token=unfiltered', data: { password: 'old' } }
  writeFileSync(join(dir, '2026-11-11.jsonl'), JSON.stringify(entry) + '\n')
  expect((await ctx.log.query({ eventPrefix: 'sample' })).entries).toMatchObject([{ msg: '[redacted]', data: {} }])
  expect((await ctx.log.query({ text: 'unfiltered' })).entries).toEqual([])
})

it('keeps warnings and caps low-level lines once per UTC day, including after restart', async () => {
  const { ctx, dir } = await setup()
  const path = join(dir, '2026-11-11.jsonl')
  writeFileSync(path, '')
  truncateSync(path, 25 * 1024 * 1024 - 1)
  appendFileSync(path, '\n')
  for (let n = 0; n < 2; n++) {
    ctx.log.write('debug', 'debug.dropped')
    ctx.log.write('info', 'info.dropped')
    ctx.log.write('warn', 'warn.kept')
    ctx.log.flush()
  }
  await ctx.fiber.dispose()
  const restarted = new Context()
  contexts.push(restarted)
  await restarted.plugin(Log, { dataDir: join(dir, '..'), now: () => new Date('2026-11-11T12:10:00Z') })
  restarted.log.write('info', 'info.also_dropped')
  restarted.log.write('error', 'error.kept')
  const { entries } = await restarted.log.query({ eventPrefixes: ['error.', 'warn.', 'log.capped'] })
  expect(entries.map(entry => entry.event)).toEqual(['error.kept', 'warn.kept', 'log.capped', 'warn.kept'])
})

it('reports the previous UTC day’s stored bytes, lines, and largest events once', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-11T23:59:58.000Z'), toFake: ['Date', 'setInterval', 'clearInterval'] })
  const { ctx, dir } = await setup(undefined, () => new Date())
  ctx.log.write('info', 'small.event')
  ctx.log.write('info', 'large.event', { msg: 'x'.repeat(700) })
  ctx.log.flush()
  const path = join(dir, '2026-11-11.jsonl')
  const bytes = statSync(path).size
  vi.advanceTimersByTime(2_000)
  await expect.poll(async () => {
    vi.advanceTimersByTime(1000)
    return (await ctx.log.query({ from: '2026-11-12', eventPrefix: 'log.sizes' })).entries
  }).toMatchObject([
    { data: { day: '2026-11-11', bytes, lines: 2, topEvents: [{ event: 'large.event' }, { event: 'small.event' }] } },
  ])
  vi.advanceTimersByTime(60_000)
  expect((await ctx.log.query({ from: '2026-11-12', eventPrefix: 'log.sizes' })).entries).toHaveLength(1)
})
