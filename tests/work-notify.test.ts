import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import type { Task } from '../src/shared/contract'

const show = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { setBadgeCount: vi.fn() }, Notification: class {
  static isSupported() { return true }
  on() {}
  show = show
} }))
import { notifyWork } from '../src/main/notify'
import { DEFAULT_NOTICE_PREFS } from '../src/shared/notice-prefs'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); show.mockClear() })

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
