import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import type { Task } from '../src/shared/contract'

const show = vi.hoisted(() => vi.fn())
const onNotice = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { setBadgeCount: vi.fn() }, Notification: class {
  static isSupported() { return true }
  on = onNotice
  show = show
} }))
import { notifyLinkRequests, notifyWork, showNotice } from '../src/main/notify'
import { DEFAULT_NOTICE_PREFS } from '../src/shared/notice-prefs'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); show.mockClear(); onNotice.mockClear() })

it('opens Devices when a system notice for a new link request is clicked', () => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  let requests: (count: number, fresh: boolean) => void = () => {}
  const ctx = { on: vi.fn((_, listener) => { requests = listener; return () => {} }) }
  let focused = true
  const send = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => focused, isMinimized: () => false,
    show: vi.fn(), focus: vi.fn(), webContents: { send } }
  notifyLinkRequests(ctx as unknown as Context, window as unknown as BrowserWindow)
  expect(ctx.on).toHaveBeenCalledWith('link/requests', expect.any(Function))
  requests(1, true)
  focused = false
  requests(0, false)
  expect(show).not.toHaveBeenCalled()
  requests(1, true)
  expect(show).toHaveBeenCalledOnce()
  onNotice.mock.calls.find(([event]) => event === 'click')![1]()
  expect(window.focus).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith('perkos:event', { type: 'link/open' })
})

it('keeps system notices working when their console writes fail', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {
    throw Object.assign(new Error('write EIO'), { code: 'EIO' })
  })
  const error = vi.spyOn(console, 'error').mockImplementation(() => {
    throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  })
  const window = { isDestroyed: () => false } as BrowserWindow
  expect(() => showNotice(window, 'Title', 'Body')).not.toThrow()
  expect(show).toHaveBeenCalledOnce()
  expect(info).toHaveBeenCalledOnce()
  const failed = onNotice.mock.calls.find(([event]) => event === 'failed')![1]
  expect(() => failed({}, 'System refused the notice')).not.toThrow()
  expect(error).toHaveBeenCalledOnce()
})

it('delivers startup, focused reminders, one hold transition, settlement, and disposes', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  let tasks: Task[] = ['a', 'b', 'c'].map(id => ({ id, projectId: 'p', name: id, prompt: '', status: 'Review', priority: 'Medium', result: 'Done', createdAt: 0, updatedAt: 0 }))
  const project = { id: 'p', name: 'Runtime changes', autoRun: true, reviewLimit: 4 }
  const callbacks = new Map<string, () => void>()
  const ctx = {
    projects: { list: () => [project], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: () => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  let focused = true
  const send = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => focused, webContents: { send, on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  expect(show).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: expect.stringContaining('3 tasks wait for you'), announce: true }))
  vi.advanceTimersByTime(15 * 60_000)
  expect(show).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ announce: true }))
  focused = false
  project.reviewLimit = 3
  callbacks.get('projects/changed')!()
  vi.advanceTimersByTime(500)
  expect(show).toHaveBeenCalledTimes(2)
  callbacks.get('tasks/changed')!()
  vi.advanceTimersByTime(500)
  expect(show).toHaveBeenCalledTimes(2)
  tasks = tasks.map((task, index) => index === 0 ? { ...task, status: 'Done' } : task)
  callbacks.get('tasks/changed')!()
  vi.advanceTimersByTime(500)
  vi.advanceTimersByTime(30 * 60_000)
  expect(show).toHaveBeenCalledTimes(3)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: expect.stringContaining('2 tasks wait for you') }))
  tasks = tasks.map(task => ({ ...task, status: 'Done' }))
  callbacks.get('tasks/changed')!()
  vi.advanceTimersByTime(500)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: undefined }))
  vi.advanceTimersByTime(60 * 60_000)
  expect(show).toHaveBeenCalledTimes(3)
  stop()
  expect(callbacks.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('tells a stopped task once when the lead asks the person about it and the escalation then closes', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const base: Task = { id: 't1', projectId: 'p', code: 'TASK-1', name: 't1', prompt: '', status: 'In progress', priority: 'Medium', createdAt: 0, updatedAt: 0 }
  let tasks: Task[] = [base]
  let messages: Array<Record<string, unknown>> = []
  const callbacks = new Map<string, () => void>()
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Runtime changes' }], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => messages },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: () => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  const change = (): void => { callbacks.get('tasks/changed')!(); vi.advanceTimersByTime(500) }
  expect(show).toHaveBeenCalledTimes(0)
  // The task stops while the lead is still deciding it: nothing for the person yet.
  tasks = [{ ...base, dispatchState: 'failed', error: 'no model' }]
  messages = [{ id: 'm1', projectId: 'p', from: 'sparky', to: 'lead', taskId: 't1', text: 'stuck', ok: false, at: 0 }]
  change()
  expect(show).toHaveBeenCalledTimes(0)
  // The lead asks the person: one notice.
  messages = [{ id: 'm1', projectId: 'p', from: 'sparky', to: 'lead', taskId: 't1', text: 'stuck', ok: true, at: 0 }, { id: 'm2', projectId: 'p', from: 'sparky', to: 'person', taskId: 't1', text: 'TASK-1 stopped: what now?', ok: false, at: 1 }]
  change()
  expect(show).toHaveBeenCalledTimes(1)
  // The question is resolved while the task stays failed: it shows as stopped, and is not told again.
  messages = messages.map(message => ({ ...message, ok: true }))
  change()
  expect(show).toHaveBeenCalledTimes(1)
  stop()
})

it('announces a blocked builder once and names it even in a grouped notice', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const base: Task = { id: 't1', projectId: 'p', name: 'Build', prompt: '', status: 'In progress', priority: 'Medium', createdAt: 0, updatedAt: 0 }
  let tasks = [base, { ...base, id: 'review', status: 'Review' as const }]
  const callbacks = new Map<string, () => void>()
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Runtime changes' }], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: () => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  try {
    const blocked: Task = { ...base, status: 'Backlog', dispatchState: 'failed', error: 'Scout cannot run commands.', commandBlockId: 'run', commandAttempt: { id: 'run', denied: true, ran: false } }
    tasks = [blocked, tasks[1]!]
    callbacks.get('tasks/changed')!()
    vi.advanceTimersByTime(500)
    expect(log).toHaveBeenLastCalledWith('[notice] Shown', { title: '2 tasks wait for you in Runtime changes', body: 'Scout cannot run commands.' })
    tasks = [blocked]
    callbacks.get('tasks/changed')!()
    vi.advanceTimersByTime(60 * 60_000)
    expect(show).toHaveBeenCalledTimes(2)
  } finally { stop() }
})

it('shows a local daily summary while the window is focused', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  ctx.provide('projects')
  ctx.provide('profile')
  ctx.set('projects', { list: () => [] })
  ctx.set('profile', { noticePrefs: () => DEFAULT_NOTICE_PREFS })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx, window as unknown as BrowserWindow)
  const digest = {
    projectId: 'p', projectName: 'Runtime', since: 1, until: 2,
    merged: [], mergedCount: 0, running: [], runningCount: 0, needsYou: [], text: 'Runtime has an update.',
  }
  try {
    ctx.emit('task/milestone', { type: 'task/milestone', milestone: 'digest', projectId: 'p', at: 2, digest })
    expect(show).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('[notice] Shown', { title: 'Today in Runtime', body: digest.text })
  } finally {
    stop()
    await ctx.fiber.dispose()
  }
})
