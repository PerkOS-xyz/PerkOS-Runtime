import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { MessageBoxOptions } from 'electron'
import { createApi } from '../src/main/api'
import { CrashKeeper, guardConsoleWrite, guardProcess, guardWindow, recordStartFailure, reloadLimit, reportWatchdogEvents, startCrashReporter } from '../src/main/crashes'

const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function journal() {
  const lines: Array<{ level: string; event: string; fields: { msg?: string; data?: unknown } }> = []
  return { lines, write: (level: string, event: string, fields = {}) => { lines.push({ level, event, fields }) }, flush: vi.fn() }
}

function fakeWindow() {
  const webContents = Object.assign(new EventEmitter(), {
    loadURL: vi.fn(async (_url: string) => undefined),
    forcefullyCrashRenderer: vi.fn(),
  })
  return Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false })
}

function fakeHangNotice() {
  return vi.fn(({ signal }: MessageBoxOptions) => new Promise<void>(resolve => {
    signal?.addEventListener('abort', () => resolve(), { once: true })
  }))
}

const build = { version: '0.0.1-abc1234', commit: 'abc1234def' }

it('journals and tells the person about each unread watchdog event once across starts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-watchdog-')); dirs.push(dir)
  mkdirSync(join(dir, 'watchdog'))
  writeFileSync(join(dir, 'watchdog', 'events.jsonl'), [
    { at: 200_000, kind: 'hung', silentMs: 190_000 },
    { at: 250_000, kind: 'ended' },
    { at: 300_000, kind: 'gave_up' },
  ].map(event => JSON.stringify(event)).join('\n') + '\n')
  const log = journal()
  const notify = vi.fn()
  for (let start = 0; start < 2; start++) {
    const keeper = new CrashKeeper(build)
    keeper.attach(log)
    reportWatchdogEvents(dir, keeper, 'Studio', notify)
  }
  expect(log.lines.map(line => line.event)).toEqual(['watchdog.restarted', 'watchdog.restarted', 'watchdog.gave_up'])
  expect(log.lines[0]!.fields.data).toMatchObject({ kind: 'hung', silentMs: 190_000 })
  expect(notify.mock.calls.flat()).toEqual([
    'The app on Studio stopped answering for 3 minutes and was restarted. Tasks that were running start again from their folders.',
    'The app on Studio ended by itself and was started again.',
    'The app on Studio stopped trying to restart after two restarts in an hour.',
  ])
})

it('starts the crash reporter with its dumps in the data folder and uploads off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-crashes-')); dirs.push(dir)
  const setPath = vi.fn(); const start = vi.fn()
  expect(startCrashReporter({ setPath }, { start }, dir)).toBe(join(dir, 'crashes'))
  expect(existsSync(join(dir, 'crashes'))).toBe(true)
  expect(setPath).toHaveBeenCalledWith('crashDumps', join(dir, 'crashes'))
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ uploadToServer: false }))
  // Nowhere to send to: nothing leaves the computer.
  expect(start.mock.calls[0]![0]).not.toHaveProperty('submitURL')
})

it('reloads a window whose process went, with a journal line, and shows the Reload page the fourth time in a minute', () => {
  const keeper = new CrashKeeper(build); const log = journal(); keeper.attach(log)
  const window = fakeWindow()
  let now = 1_000_000
  const allow = reloadLimit()
  const showHangNotice = fakeHangNotice()
  guardWindow(keeper, window, { showHangNotice, recoveryUrl: 'file:///app/index.html#old', allowReload: () => allow(now) })
  for (let n = 0; n < 4; n++) { window.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 }); now += 5_000 }
  expect(window.webContents.loadURL.mock.calls.map(call => call[0])).toEqual([
    'file:///app/index.html#reloaded', 'file:///app/index.html#reloaded', 'file:///app/index.html#reloaded', 'file:///app/index.html#crashed',
  ])
  expect(log.lines.map(line => [line.event, (line.fields.data as { action: string }).action])).toEqual([
    ['crash.window_gone', 'reloaded'], ['crash.window_gone', 'reloaded'], ['crash.window_gone', 'reloaded'], ['crash.window_gone', 'reload_page'],
  ])
  expect(log.lines[0]!.fields.data).toEqual(expect.objectContaining({ kind: 'window_gone', reason: 'killed', version: build.version, commit: build.commit }))
  expect(log.flush).toHaveBeenCalled()
  expect(showHangNotice).not.toHaveBeenCalled()
  // A minute later it reloads by itself again.
  now += 60_000
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
  expect(window.webContents.loadURL).toHaveBeenLastCalledWith('file:///app/index.html#reloaded')
})

it('leaves a responsive window and a clean renderer exit alone', () => {
  vi.useFakeTimers()
  const keeper = new CrashKeeper(build); const log = journal(); keeper.attach(log)
  const window = fakeWindow()
  const showHangNotice = fakeHangNotice()
  guardWindow(keeper, window, { showHangNotice, recoveryUrl: 'file:///app/index.html' })
  window.emit('responsive')
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  vi.advanceTimersByTime(5_000)
  expect(showHangNotice).not.toHaveBeenCalled()
  expect(window.webContents.forcefullyCrashRenderer).not.toHaveBeenCalled()
  expect(window.webContents.loadURL).not.toHaveBeenCalled()
  expect(log.lines).toEqual([])
})

it('shows one native warning for a hang and closes it when the window responds', () => {
  vi.useFakeTimers()
  const keeper = new CrashKeeper(build); const log = journal(); keeper.attach(log)
  const window = fakeWindow()
  const showHangNotice = fakeHangNotice()
  guardWindow(keeper, window, { showHangNotice, recoveryUrl: 'file:///app/index.html' })
  window.emit('unresponsive')
  window.emit('unresponsive')
  expect(showHangNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'warning', message: 'This PerkOS window isn’t responding.',
  }))
  const signal = showHangNotice.mock.calls[0]![0].signal
  expect(signal?.aborted).toBe(false)
  window.emit('responsive')
  expect(signal?.aborted).toBe(true)
  vi.advanceTimersByTime(5_000)
  expect(window.webContents.forcefullyCrashRenderer).not.toHaveBeenCalled()
  expect(window.webContents.loadURL).not.toHaveBeenCalled()
  expect(log.lines.map(line => line.event)).toEqual(['window.unresponsive', 'window.responsive'])
})

it('keeps a project window warning open until recovery without forcing a reload', () => {
  vi.useFakeTimers()
  const window = fakeWindow()
  const showHangNotice = fakeHangNotice()
  guardWindow(new CrashKeeper(build), window, { showHangNotice })
  window.emit('unresponsive')
  const signal = showHangNotice.mock.calls[0]![0].signal
  vi.advanceTimersByTime(10_000)
  expect(signal?.aborted).toBe(false)
  expect(window.webContents.forcefullyCrashRenderer).not.toHaveBeenCalled()
  window.emit('responsive')
  expect(signal?.aborted).toBe(true)
  window.emit('unresponsive')
  expect(showHangNotice).toHaveBeenCalledTimes(2)
  expect(showHangNotice.mock.calls[1]![0].signal?.aborted).toBe(false)
  window.emit('closed')
})

it('ends a still-hung renderer after five seconds and reloads it through the crash guard', () => {
  vi.useFakeTimers()
  const keeper = new CrashKeeper(build); const log = journal(); keeper.attach(log)
  const window = fakeWindow()
  const { forcefullyCrashRenderer, loadURL } = window.webContents
  const showHangNotice = fakeHangNotice()
  guardWindow(keeper, window, { showHangNotice, recoveryUrl: 'file:///app/index.html' })
  for (let i = 1; i <= 4; i++) {
    window.emit('unresponsive')
    vi.advanceTimersByTime(4_999)
    window.emit('unresponsive')
    expect(forcefullyCrashRenderer).toHaveBeenCalledTimes(i - 1)
    vi.advanceTimersByTime(1)
    expect(forcefullyCrashRenderer).toHaveBeenCalledTimes(i)
    const signal = showHangNotice.mock.calls[i - 1]![0].signal
    expect(signal?.aborted).toBe(false)
    window.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 })
    expect(signal?.aborted).toBe(true)
    expect(loadURL).toHaveBeenCalledTimes(i)
    expect(loadURL).toHaveBeenLastCalledWith(`file:///app/index.html#${i < 4 ? 'reloaded' : 'crashed'}`)
  }
  expect(log.lines.filter(line => line.event === 'window.unresponsive')).toHaveLength(4)
  expect(log.lines.at(-1)?.fields.data).toMatchObject({ reason: 'unresponsive', action: 'reload_page' })
})

it.each(['closed', 'render-process-gone'])('closes the warning and cancels hang recovery on %s', event => {
  vi.useFakeTimers()
  const window = fakeWindow()
  const showHangNotice = fakeHangNotice()
  guardWindow(new CrashKeeper(build), window, { showHangNotice, recoveryUrl: 'file:///app/index.html' })
  window.emit('unresponsive')
  if (event === 'closed') window.emit('closed')
  else window.webContents.emit(event, {}, { reason: 'crashed', exitCode: 1 })
  expect(showHangNotice.mock.calls[0]![0].signal?.aborted).toBe(true)
  vi.advanceTimersByTime(5_000)
  expect(window.webContents.forcefullyCrashRenderer).not.toHaveBeenCalled()
})

it('journals helper processes that went and the main process errors, also those from before the journal was there', () => {
  const keeper = new CrashKeeper(build)
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  const app = new EventEmitter()
  guardProcess(keeper, proc, app)
  proc.emit('uncaughtException', new Error('boom at startup'))
  const log = journal(); keeper.attach(log)
  proc.emit('unhandledRejection', 'no reason')
  app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 5 })
  app.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0, name: 'Audio' })
  expect(log.lines.map(line => line.event)).toEqual(['crash.main_error', 'crash.main_error', 'crash.child_gone'])
  expect(log.lines[0]!.fields.data).toEqual(expect.objectContaining({ kind: 'main_error', message: 'boom at startup', commit: build.commit }))
  expect(log.lines[2]!.fields.data).toEqual(expect.objectContaining({ process: 'GPU', reason: 'crashed', exitCode: 5 }))
})

it.each(['stdout', 'stderr', 'console'] as const)('journals the first terminal write failure from %s and keeps going', first => {
  const keeper = new CrashKeeper(build)
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  guardProcess(keeper, proc, new EventEmitter())
  const eio = Object.assign(new Error('write EIO'), { code: 'EIO' })
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  if (first === 'console') guardConsoleWrite('stderr', () => { throw eio })
  else proc[first].emit('error', eio)

  const log = journal()
  keeper.attach(log)
  proc.stdout.emit('error', epipe)
  proc.stderr.emit('error', epipe)
  guardConsoleWrite('stdout', () => { throw epipe })
  const other = Object.assign(new Error('write EBADF'), { code: 'EBADF' })
  expect(() => proc.stderr.emit('error', other)).toThrow(other)
  expect(() => guardConsoleWrite('stderr', () => { throw other })).toThrow(other)
  expect(log.lines).toEqual([
    expect.objectContaining({
      level: 'warn',
      event: 'app.terminal_lost',
      fields: expect.objectContaining({ data: { stream: first === 'console' ? 'stderr' : first, code: 'EIO', ...build } }),
    }),
  ])
  expect(log.flush).toHaveBeenCalledTimes(1)
})

it('saves the report only from this computer\'s own window, through its save dialog', async () => {
  const crashFile = vi.fn(() => '{"crashes":[]}')
  const ctx = { get: (name: string) => (name === 'health' ? { crashFile } : undefined) } as unknown as Context
  const saveReport = vi.fn(async () => true)
  const paired = createApi(ctx, { local: false, pickFolder: async () => undefined, openExternal: async () => {}, saveReport })
  await expect(Promise.resolve().then(() => paired.handlers['health.saveReport']!())).rejects.toThrow('Do this in PerkOS Runtime')
  expect(crashFile).not.toHaveBeenCalled()
  const local = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {}, saveReport })
  await expect(local.handlers['health.saveReport']!()).resolves.toBe(true)
  expect(crashFile).toHaveBeenCalledWith(expect.objectContaining({ node: process.versions.node, platform: expect.stringContaining(process.platform) }))
  expect(saveReport).toHaveBeenCalledWith(expect.stringMatching(/^perkos-report-\d{4}-\d{2}-\d{2}\.json$/), '{"crashes":[]}')
})

it('allows three reloads a minute', () => {
  const allow = reloadLimit()
  expect([allow(0), allow(1), allow(2), allow(3), allow(59_999), allow(60_000)]).toEqual([true, true, true, false, false, true])
})

it('journals app.stopping with reason start-failed and flushes it once the journal is attached', () => {
  const log = journal()
  const keeper = new CrashKeeper(build)
  keeper.attach(log)
  log.flush.mockClear()
  recordStartFailure(keeper, new Error('port in use'))
  expect(log.lines).toHaveLength(1)
  expect(log.lines[0]).toMatchObject({ level: 'error', event: 'app.stopping', fields: { data: { reason: 'start-failed', version: build.version, commit: build.commit } } })
  expect(String((log.lines[0]!.fields.data as { message: string }).message)).toContain('port in use')
  expect(log.flush).toHaveBeenCalledTimes(1)
})

it('keeps the start-failed line of a failure before the journal exists and writes it when attached', () => {
  const keeper = new CrashKeeper(build)
  recordStartFailure(keeper, 'early')
  recordStartFailure(undefined, 'no keeper')
  const log = journal()
  keeper.attach(log)
  expect(log.lines.map(line => line.event)).toEqual(['app.stopping'])
  expect(log.flush).toHaveBeenCalled()
})
