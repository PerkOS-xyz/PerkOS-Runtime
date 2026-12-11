import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { noteStarted, noteStopping } from '../src/main/core/app'
import { Log, type LogEntry } from '../src/main/core/log'
import { journalProcessErrors } from '../src/main/core/process-errors'
import { windowErrors } from '../src/main/core/window-errors'
import { restartAfterUpdate } from '../src/main/update-restart'

const T0 = Date.parse('2026-11-17T12:00:00Z')
const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

/** A journal in a temp data folder with a clock the test moves. */
async function journal(dataDir = mkdtempSync(join(tmpdir(), 'perkos-errors-')), clock = { at: T0 }) {
  if (!roots.includes(dataDir)) roots.push(dataDir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Log, { dataDir, now: () => new Date(clock.at) })
  return { ctx, dataDir, clock, file: join(dataDir, 'logs', '2026-11-17.jsonl') }
}
/** The journal lines for a filter, oldest first. */
const ask = async (ctx: Context, filter: Parameters<Log['query']>[0] = {}): Promise<LogEntry[]> => (await ctx.log.query(filter)).entries.reverse()
const lines = (file: string): LogEntry[] => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as LogEntry)

function boom(which: number): Error {
  if (which === 1) return new Error('first')
  return new Error('second')
}

it('journals an error with its code, place, a relative frame and a stack hash', async () => {
  const { ctx } = await journal()
  ctx.log.error('work.reconcile', 'work.ts reviewTasks', boom(1), { taskId: 'task-1' })
  const [entry] = await ask(ctx, { eventPrefix: 'error.caught' })
  expect(entry).toMatchObject({ level: 'error', event: 'error.caught', taskId: 'task-1' })
  const data = entry!.data as { code: string; where: string; errorName: string; message: string; stackHash: string; frames: string[] }
  expect(data).toMatchObject({ code: 'work.reconcile', where: 'work.ts reviewTasks', errorName: 'Error', message: 'first' })
  expect(data.frames.length).toBeGreaterThan(0)
  expect(data.frames.length).toBeLessThanOrEqual(3)
  expect(data.frames[0]).toMatch(/^boom tests\/error-journal\.test\.ts:\d+$/)
  expect(data.stackHash).toMatch(/^[0-9a-f]{12}$/)
})

it('gives the same stack hash to two errors thrown from the same place on different lines, and warns for an expected one', async () => {
  const { ctx } = await journal()
  ctx.log.error('link.socket', 'node-link.ts socket', boom(1), { expected: true })
  ctx.log.error('link.socket', 'node-link.ts socket', boom(2))
  const entries = await ask(ctx, { eventPrefix: 'error.caught' })
  expect(entries.map(entry => entry.level)).toEqual(['warn', 'error'])
  const [first, second] = entries.map(entry => entry.data as { stackHash: string; frames: string[] })
  expect(first!.frames[0]).not.toBe(second!.frames[0])
  expect(first!.stackHash).toBe(second!.stackHash)
})

it('keeps no secret and no argument: the message is redacted and cut', async () => {
  const { ctx, file } = await journal()
  const secret = 'sk-' + 'a'.repeat(30)
  ctx.log.error('io.step', 'x.ts y', new Error(secret))
  ctx.log.error('io.step', 'x.ts z', new Error('token=abcdef123456 was refused'))
  ctx.log.error('io.step', 'x.ts long', new Error('word '.repeat(200)))
  ctx.log.flush()
  const text = readFileSync(file, 'utf8')
  expect(text).not.toContain(secret)
  expect(text).not.toContain('abcdef123456')
  const [, , long] = lines(file)
  expect((long!.data as { message: string }).message.length).toBeLessThanOrEqual(300)
})

it('does not throw when the logs folder cannot be written', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-errors-'))
  // A file where the folder should be.
  writeFileSync(join(dataDir, 'logs'), 'not a folder')
  const { ctx } = await journal(dataDir)
  expect(() => ctx.log.error('io.step', 'x.ts y', boom(1))).not.toThrow()
  expect(() => ctx.log.error('io.step', 'x.ts y', undefined)).not.toThrow()
  expect(() => ctx.log.error('io.step', 'x.ts y', { toString() { throw new Error('no') } })).not.toThrow()
  expect(() => ctx.log.flush()).not.toThrow()
})

it('writes 50 identical lines in 9 minutes as one, then one repeated line when a different line follows', async () => {
  const { ctx, clock, file } = await journal()
  for (let n = 0; n < 50; n++) {
    ctx.log.write('warn', 'review.failed', { taskId: 'task-71', reviewId: 'r-1', msg: 'diff too large for every reviewer' })
    clock.at += 10_000
  }
  ctx.log.flush()
  expect(lines(file).filter(entry => entry.event === 'review.failed')).toHaveLength(1)
  expect(lines(file).filter(entry => entry.event === 'review.failed.repeated')).toHaveLength(0)
  // A different line of the same kind ends the run.
  ctx.log.write('warn', 'review.failed', { taskId: 'task-71', reviewId: 'r-1', msg: 'No reviewer reachable' })
  ctx.log.flush()
  const written = lines(file)
  expect(written.filter(entry => entry.event === 'review.failed')).toHaveLength(2)
  const repeated = written.filter(entry => entry.event === 'review.failed.repeated')
  expect(repeated).toHaveLength(1)
  expect(repeated[0]).toMatchObject({ taskId: 'task-71', reviewId: 'r-1', level: 'warn', msg: 'diff too large for every reviewer', data: { count: 49 } })
  expect((repeated[0]!.data as { firstAt: string; lastAt: string }).firstAt < (repeated[0]!.data as { lastAt: string }).lastAt).toBe(true)
})

it('sums up a run every 10 minutes and always writes knowledge events', async () => {
  const { ctx, clock, file } = await journal()
  for (let n = 0; n < 130; n++) {
    ctx.log.write('warn', 'review.failed', { taskId: 'task-71', msg: 'diff too large for every reviewer' })
    clock.at += 13_400
  }
  // Quiet for ten minutes: the run that was still counting is summed up.
  clock.at += 11 * 60_000
  ctx.log.flush()
  const written = lines(file)
  // About 29 minutes: the first line, and a sum-up each 10 minutes, not 130 lines.
  expect(written.length).toBeLessThanOrEqual(8)
  expect(written.filter(entry => entry.event === 'review.failed.repeated').reduce((sum, entry) => sum + (entry.data as { count: number }).count, 0)).toBeGreaterThanOrEqual(120)
  // Knowledge events are always written, including identical messages with different data.
  const send = (msg: string, data: unknown): void => ctx.log.write('info', 'knowledge.sent', { taskId: 'task-1', msg, data })
  send('Sent', { titles: ['A'], chars: 10 })
  send('Sent', { titles: ['B'], chars: 99 })
  send('Sent again', { titles: ['A'], chars: 10 })
  expect((await ask(ctx, { eventPrefix: 'knowledge.sent' })).filter(entry => entry.event === 'knowledge.sent')).toHaveLength(3)
})

it('shows counts for existing Knowledge journal entries without returning earlier titles', async () => {
  const { ctx, file } = await journal()
  writeFileSync(file, JSON.stringify({ ts: new Date(T0).toISOString(), level: 'info', event: 'knowledge.sent',
    data: { titles: ['Old private title'] } }) + '\n')
  const entries = await ask(ctx, { eventPrefix: 'knowledge.sent' })
  expect(entries).toEqual([expect.objectContaining({ data: { sourceCount: 1 } })])
  expect(JSON.stringify(entries)).not.toContain('Old private title')
})

it('folds 208 identical lines of TASK-71 into 1 line, even when their data changes', async () => {
  const { ctx, clock, file } = await journal()
  for (let n = 0; n < 208; n++) {
    ctx.log.write('warn', 'review.failed', { taskId: 'TASK-71', reviewId: 'r-1', msg: 'diff too large for every reviewer', data: { chars: 1000 + n } })
    clock.at += 2_000
  }
  ctx.log.flush()
  const written = lines(file)
  expect(written.filter(entry => entry.event === 'review.failed')).toHaveLength(1)
  expect(written.filter(entry => entry.event.startsWith('review.failed'))).toHaveLength(1)
  clock.at += 10 * 60_000
  ctx.log.flush()
  expect(lines(file).filter(entry => entry.event === 'review.failed.repeated')).toEqual([expect.objectContaining({ data: expect.objectContaining({ count: 207 }) })])
  // The key is event, level, task, review and message: another level or message is another line.
  ctx.log.write('error', 'review.failed', { taskId: 'TASK-71', reviewId: 'r-1', msg: 'diff too large for every reviewer' })
  ctx.log.write('warn', 'review.failed', { taskId: 'TASK-72', reviewId: 'r-1', msg: 'diff too large for every reviewer' })
  ctx.log.flush()
  expect(lines(file).filter(entry => entry.event === 'review.failed')).toHaveLength(3)
})

it('journals the errors nobody caught in the process, and flushes at once', async () => {
  const { ctx, file } = await journal()
  const proc = new EventEmitter()
  const stop = journalProcessErrors(proc as never, () => ctx.log)
  proc.emit('uncaughtExceptionMonitor', boom(1), 'uncaughtException')
  proc.emit('unhandledRejection', boom(2), Promise.resolve())
  // Read from the disk: no flush by the test.
  const written = lines(file).filter(entry => entry.event === 'error.caught')
  expect(written.map(entry => (entry.data as { code: string }).code)).toEqual(['main.uncaught', 'main.rejection'])
  stop()
  proc.emit('unhandledRejection', boom(2), Promise.resolve())
  expect(lines(file).filter(entry => entry.event === 'error.caught')).toHaveLength(2)
})

it('keeps 20 of 30 window reports in a minute, cut short and with component names only', () => {
  let at = T0
  const log = { error: vi.fn() }
  const report = windowErrors(() => log as never, () => at)
  const one = { code: 'window.render', view: 'board', message: 'm'.repeat(500), components: ['Board', 'Card', { props: { secret: 1 } }] }
  const results = Array.from({ length: 30 }, () => report(one))
  expect(results.filter(Boolean)).toHaveLength(20)
  expect(log.error).toHaveBeenCalledTimes(20)
  const [code, where, error, fields] = log.error.mock.calls[0]!
  expect(code).toBe('window.render')
  expect(where).toContain('board')
  expect((error as Error).message).toHaveLength(300)
  expect(fields).toEqual({ extra: { view: 'board', components: ['Board', 'Card'] } })
  // A minute later it reports again; a code the window may not use is refused.
  at += 60_000
  expect(report(one)).toBe(true)
  expect(report({ ...one, code: 'main.uncaught' })).toBe(false)
})

it('refuses diagnostics.report to a paired device and journals what the own window sends', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  const { ctx, file } = await journal()
  const stub = { get: (name: string) => (name === 'log' ? ctx.log : undefined) } as unknown as Context
  const host = { pickFolder: async () => undefined, openExternal: async () => {} }
  const paired = createApi(stub, { ...host, local: false })
  expect(() => paired.handlers['diagnostics.report']!({ code: 'window.render', view: 'board', message: 'x', components: [] })).toThrow('Do this in PerkOS Runtime')
  const own = createApi(stub, { ...host, local: true })
  for (let n = 0; n < 30; n++) own.handlers['diagnostics.report']!({ code: 'window.uncaught', view: `home-${n}`, message: `failure ${n}`, components: ['Home'] })
  const sample = { code: 'window.long_tasks', view: 'board', count: 2, totalMs: 180, maxMs: 105 }
  expect(() => paired.handlers['diagnostics.report']!(sample)).toThrow('Do this in PerkOS Runtime')
  own.handlers['diagnostics.report']!({ ...sample, totalMs: Infinity })
  own.handlers['diagnostics.report']!(sample)
  ctx.log.flush()
  const entries = lines(file)
  const { code: _code, ...data } = sample
  expect(entries.filter(entry => entry.event === 'window.long_tasks')).toEqual([
    expect.objectContaining({ level: 'info', data }),
  ])
  const written = entries.filter(entry => entry.event === 'error.caught')
  // Each view differs, so none folds: 20 of the 30 reports are kept.
  expect(written).toHaveLength(20)
  expect(written[0]!.data).toMatchObject({ code: 'window.uncaught', view: 'home-0', components: ['Home'] })
})

it('says how the last run ended when it starts: crash when its marker was left, clean after a stop', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-errors-'))
  roots.push(dataDir)
  const build = { version: '0.1.1234', commit: 'abc1234' }
  // The last run left its marker: it did not stop cleanly.
  writeFileSync(join(dataDir, 'running.json'), JSON.stringify({ bootId: 'old', pid: 1, startedAt: 1_000, aliveAt: 61_000 }))
  const first = await journal(dataDir)
  noteStarted(first.ctx, { dataDir, build, now: () => T0 })
  const [crashed] = await ask(first.ctx, { eventPrefix: 'app.started' })
  expect(crashed!.data).toMatchObject({ version: '0.1.1234', commit: 'abc1234', pid: process.pid, previousExit: 'crash', previousUptimeMs: 60_000 })
  expect(typeof (crashed!.data as { bootId: string }).bootId).toBe('string')
  noteStopping(first.ctx, 'quit')
  await first.ctx.fiber.dispose()
  contexts.splice(contexts.indexOf(first.ctx), 1)
  // A clean stop removed the marker: the next start reads clean, with how long the run lasted.
  const second = await journal(dataDir, { at: T0 + 5 * 60_000 })
  noteStarted(second.ctx, { dataDir, build, now: () => T0 + 5 * 60_000 })
  const started = await ask(second.ctx, { eventPrefix: 'app.' })
  expect(started.map(entry => entry.event)).toEqual(['app.started', 'app.stopping', 'app.started'])
  expect(started[1]!.data).toMatchObject({ reason: 'quit', uptimeMs: 0 })
  expect(started[2]!.data).toMatchObject({ previousExit: 'clean', previousUptimeMs: 0 })
})

it('reads unknown when there was no earlier run', async () => {
  const { ctx, dataDir } = await journal()
  noteStarted(ctx, { dataDir, now: () => T0 })
  expect((await ask(ctx, { eventPrefix: 'app.started' }))[0]!.data).toMatchObject({ previousExit: 'unknown', previousUptimeMs: null, version: 'unknown' })
})

it('writes app.stopping to the disk before the update restart exits', async () => {
  const { ctx, dataDir, file } = await journal()
  noteStarted(ctx, { dataDir, now: () => T0 })
  mkdirSync(dataDir, { recursive: true })
  let onDisk = ''
  const app = { relaunch: vi.fn(), exit: vi.fn(() => { onDisk = readFileSync(file, 'utf8') }) }
  await restartAfterUpdate(app, dataDir, dataDir, async () => undefined, {}, () => noteStopping(ctx, 'update'))
  expect(app.relaunch).toHaveBeenCalled()
  expect(app.exit).toHaveBeenCalledWith(0)
  const stopping = onDisk.trim().split('\n').map(line => JSON.parse(line) as LogEntry).find(entry => entry.event === 'app.stopping')
  expect(stopping?.data).toMatchObject({ reason: 'update' })
})
