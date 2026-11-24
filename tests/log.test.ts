import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Log, type LogFields, type LogLevel } from '../src/main/core/log'
import * as fs from 'node:fs'

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  return { ...original, readdirSync: vi.fn(original.readdirSync) }
})

const roots: string[] = []
// These fixtures exercise storage with arbitrary historical event names.
const journalContext = (): Context & { log: { write(level: LogLevel, event: string, fields?: LogFields): void } } => new Context()

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
async function setup(retention?: { days: number; bytes: number }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-log-'))
  roots.push(dataDir)
  const ctx = journalContext()
  contexts.push(ctx)
  await ctx.plugin(Log, { dataDir, retention, now: () => new Date('2026-11-11T12:00:00Z') })
  return { ctx, dir: join(dataDir, 'logs') }
}
it('writes valid structured JSON, filters queries and flushes on disposal', async () => {
  const { ctx, dir } = await setup()
  ctx.log.write('info', 'task.started', { taskCode: 'TASK-4', runId: 'run-1', mergeAttemptId: 'merge-1' })
  ctx.log.write('error', 'review.failed', { taskCode: 'TASK-5', msg: 'Unavailable' })
  expect((await ctx.log.query({ from: '2026-11-11', to: '2026-11-11', level: 'info', eventPrefix: 'task.', taskCode: 'TASK-4' })).entries).toHaveLength(1)
  expect((await ctx.log.query({ from: '2026-11-12' })).entries).toEqual([])
  ctx.log.write('debug', 'node.online')
  await ctx.fiber.dispose()
  const entries = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event !== 'log.sizes')
  expect(entries).toHaveLength(3)
  expect(Object.keys(entries[0]).sort()).toEqual(['ts', 'level', 'event', 'nodeId', 'computer', 'projectId', 'taskId', 'taskCode', 'attemptId', 'runId', 'reviewId', 'pr', 'agentId', 'mergeAttemptId', 'by', 'msg', 'data'].sort())
  expect(entries[0]).toMatchObject({ ts: '2026-11-11T12:00:00.000Z', runId: 'run-1', mergeAttemptId: 'merge-1' })
  expect(entries[1].mergeAttemptId).toBeNull()
})
it('writes both task.finished lines for the same task', async () => {
  const { ctx } = await setup()
  for (let n = 0; n < 2; n++) ctx.log.write('info', 'task.finished', { taskId: 'task-1' })
  expect((await ctx.log.query({ eventPrefix: 'task.finished' })).entries.map(entry => entry.event)).toEqual(['task.finished', 'task.finished'])
})
it('redacts nested secrets, short prompt and diff bodies, and long strings', async () => {
  const { ctx, dir } = await setup()
  const secret = 'sk-' + 'a'.repeat(30)
  ctx.log.write('info', 'task.finished', { attemptId: 'attempt-1', msg: secret, data: { apiKey: 'hidden-value', inputTokens: 1200, token: 'hidden-token', nested: { authorization: 'private', note: secret, password: 'p' }, prompt: 'short prompt', diff: 'short diff', output: 'z'.repeat(1001) } })
  const entry = (await ctx.log.query({ eventPrefix: 'task.finished' })).entries[0]!
  expect(entry.msg).toBe('[redacted]')
  expect(entry.attemptId).toBe('attempt-1')
  const raw = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8')
  for (const text of [secret, 'hidden-value', 'hidden-token', 'short prompt', 'short diff', 'private', 'z'.repeat(1001)]) expect(raw).not.toContain(text)
  expect(entry.data).toMatchObject({ inputTokens: 1200, prompt: '[omitted: 12 characters]', diff: '[omitted: 10 characters]' })
})
it('flushes within a second', async () => {
  vi.useFakeTimers()
  const { ctx, dir } = await setup()
  ctx.log.write('info', 'task.created')
  vi.advanceTimersByTime(1000)
  expect(readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8')).toContain('task.created')
})
it('removes expired files and enforces total bytes oldest first', async () => {
  vi.useFakeTimers()
  const { ctx, dir } = await setup({ days: 30, bytes: 400 })
  rmSync(join(dir, '2026-11-11.jsonl'), { force: true })
  writeFileSync(join(dir, '2026-09-01.jsonl'), 'expired')
  writeFileSync(join(dir, '2026-11-09.jsonl'), 'a'.repeat(250))
  writeFileSync(join(dir, '2026-11-10.jsonl'), 'b'.repeat(250))
  vi.advanceTimersByTime(60_000)
  expect(readdirSync(dir).filter(name => name.endsWith('.jsonl'))).toEqual(['2026-11-10.jsonl'])
  expect(readdirSync(dir).reduce((size, name) => size + statSync(join(dir, name)).size, 0)).toBeLessThanOrEqual(400)
})
it('contains write failures and retries pending entries', async () => {
  const { ctx, dir } = await setup()
  rmSync(dir, { recursive: true })
  writeFileSync(dir, 'not a directory')
  expect(() => { ctx.log.write('error', 'review.failed'); ctx.log.flush() }).not.toThrow()
  await expect(ctx.log.query()).rejects.toThrow('Journal writes could not be read from disk.')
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
  expect(entries.map(entry => entry.event)).toEqual(['task.created', 'task.needs_person', 'task.finished', 'task.person_decided', 'task.sent_back', 'task.needs_person', 'task.finished', 'task.approved', 'task.person_decided', 'task.needs_person', 'merge.prepared', 'merge.ready', 'merge.blocked'])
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
  ctx.log.write('info', 'task.appended')
  const second = await ctx.log.query({ cursor: first.cursor, limit: 2000, eventPrefixes })
  const third = await ctx.log.query({ cursor: second.cursor, limit: 2000, eventPrefixes })
  expect([...first.entries, ...second.entries, ...third.entries]).toEqual([...source].reverse())
  expect(third).toMatchObject({ truncated: false, cursor: null })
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

it('returns positions and start that replay the expected lines and rejects damaged manifests', async () => {
  const { ctx, dir } = await setup()
  for (let i = 0; i < 5; i++) ctx.log.write('info', 'position', { msg: String(i) })
  const page = await ctx.log.query({ eventPrefix: 'position', limit: 3 }, true)
  expect(page.positions).toHaveLength(3)
  expect((await ctx.log.query({ eventPrefix: 'position', cursor: page.positions![0] })).entries.map(line => line.msg)).toEqual(['3', '2', '1', '0'])
  expect((await ctx.log.query({ eventPrefix: 'position', cursor: page.start, limit: 3 })).entries).toEqual(page.entries)
  expect(await ctx.log.auditFiles()).toMatchObject([{ file: '2026-11-11.jsonl', firstTime: '2026-11-11T12:00:00.000Z' }])
  fs.appendFileSync(join(dir, '2026-11-11.jsonl'), '{damaged\n')
  await expect(ctx.log.auditFiles()).rejects.toThrow('Cannot read journal 2026-11-11.jsonl')
})

it('prunes once a minute while idle flushes do no directory reads', async () => {
  vi.useFakeTimers()
  const { ctx, dir } = await setup()
  const reads = vi.mocked(fs.readdirSync).mockClear()
  writeFileSync(join(dir, '2026-09-01.jsonl'), 'expired')
  for (let i = 0; i < 10; i++) ctx.log.flush()
  vi.advanceTimersByTime(59_999)
  expect(reads).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(reads).toHaveBeenCalledTimes(1)
  expect(readdirSync(dir)).not.toContain('2026-09-01.jsonl')
  reads.mockClear()
})

it('caps low-level lines, retains warnings and remembers drops across restart', async () => {
  const { ctx, dir } = await setup()
  const file = join(dir, '2026-11-11.jsonl')
  fs.truncateSync(file, 25 * 1024 * 1024)
  // Restart refreshes the retained file size.
  await ctx.fiber.dispose()
  const next = journalContext()
  contexts.push(next)
  await next.plugin(Log, { dataDir: join(dir, '..'), now: () => new Date('2026-11-11T12:00:00Z') })
  next.log.write('info', 'dropped.one')
  next.log.write('warn', 'kept.warning')
  next.log.write('error', 'kept.error')
  next.log.flush()
  await next.fiber.dispose()
  const last = journalContext()
  contexts.push(last)
  await last.plugin(Log, { dataDir: join(dir, '..'), now: () => new Date('2026-11-11T12:00:00Z') })
  last.log.write('debug', 'dropped.two')
  last.log.flush()
  const raw = readFileSync(file, 'utf8')
  expect(raw.match(/"event":"log.capped"/g)).toHaveLength(1)
  expect(raw).toContain('kept.warning')
  expect(raw).toContain('kept.error')
  expect(raw).not.toContain('dropped.one')
  expect(raw).not.toContain('dropped.two')
  expect(readFileSync(join(dir, '2026-11-11.cap'), 'utf8')).toBe('2')
})

it('writes previous UTC day sizes once across restarts', async () => {
  vi.useFakeTimers()
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-size-'))
  roots.push(dataDir)
  const dir = join(dataDir, 'logs')
  fs.mkdirSync(dir)
  const line = JSON.stringify({ ts: '2026-11-10T23:59:00Z', event: 'large', level: 'info' }) + '\n'
  writeFileSync(join(dir, '2026-11-10.jsonl'), line)
  let now = new Date('2026-11-11T00:00:01Z')
  for (let i = 0; i < 2; i++) {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Log, { dataDir, now: () => now })
    await ctx.fiber.dispose()
  }
  const entries = readFileSync(join(dir, '2026-11-11.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ event: 'log.sizes', data: { day: '2026-11-10', bytes: Buffer.byteLength(line), lines: 1, dropped: 0, topEvents: [{ event: 'large', bytes: Buffer.byteLength(line) }] } })
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Log, { dataDir, now: () => now })
  now = new Date('2026-11-12T00:00:00Z')
  vi.advanceTimersByTime(60_000)
  expect((await ctx.log.query({ eventPrefix: 'log.sizes' })).entries).toHaveLength(2)
})
