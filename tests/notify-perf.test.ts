import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import type { DiskAlert, Task } from '../src/shared/contract'

const show = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { setBadgeCount: vi.fn() }, Notification: class {
  static isSupported() { return true }
  on() {}
  show = show
} }))
import { notifyWork } from '../src/main/notify'
import { DEFAULT_NOTICE_PREFS } from '../src/shared/notice-prefs'
import type { BoardNotice } from '../src/main/core/board-queue'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); show.mockClear() })

function fixture(tasks: Task[] = [], disk?: { alerts: DiskAlert[]; enabled: boolean }) {
  const callbacks = new Map<string, (notice?: BoardNotice) => void>()
  const board = vi.fn(() => tasks)
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Project' }], board },
    profile: { noticePrefs: () => ({ ...DEFAULT_NOTICE_PREFS, disk: disk?.enabled ?? true }) },
    get: (name: string) => name === 'health' && disk !== undefined ? { diskAlerts: () => disk.alerts } : undefined,
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: (notice?: BoardNotice) => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const send = vi.fn()
  const ready = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send, on: ready, removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  return { board, send, callbacks, stop, ready }
}

it('sends disk system notices when enabled, independently of project work', () => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const disk = { alerts: [{ nodeId: 'mini', level: 'warning', text: '22 GB free' }] as DiskAlert[], enabled: false }
  const f = fixture([], disk)
  try {
    expect(show).not.toHaveBeenCalled()
    disk.enabled = true
    f.callbacks.get('notices/prefs')!()
    expect(show).toHaveBeenCalledOnce()
    f.callbacks.get('health/disk')!()
    expect(show).toHaveBeenCalledOnce()
    disk.alerts = [{ nodeId: 'mini', level: 'critical', text: '8 GB free' }]
    f.callbacks.get('health/disk')!()
    expect(show).toHaveBeenCalledTimes(2)
  } finally { f.stop() }
})

it('does no board reads for a quiet minute and coalesces ten changes with a trailing call', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const f = fixture()
  vi.advanceTimersByTime(60_000)
  expect(f.board).toHaveBeenCalledTimes(1)
  f.callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(0)
  f.board.mockClear()
  for (let n = 0; n < 10; n++) {
    f.callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
    vi.advanceTimersByTime(20)
  }
  expect(f.board).not.toHaveBeenCalled()
  vi.advanceTimersByTime(10_000)
  expect(f.board).toHaveBeenCalledTimes(1)
  f.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not resend unchanged notices and refreshes a reloaded window', () => {
  vi.useFakeTimers()
  const f = fixture()
  f.callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(500)
  expect(f.send).toHaveBeenCalledTimes(1)
  f.ready.mock.calls[0]![1]()
  expect(f.send).toHaveBeenCalledTimes(2)
  f.stop()
})

it('reminds waiting projects on the clock without reading their boards', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const task = { id: 't', projectId: 'p', name: 'Work', status: 'Review', priority: 'Medium', result: 'Done', createdAt: 0, updatedAt: 0 } as Task
  const f = fixture([task])
  expect(show).toHaveBeenCalledTimes(1)
  f.board.mockClear()
  vi.advanceTimersByTime(60_000)
  const sends = f.send.mock.calls.length
  f.callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(500)
  expect(f.send).toHaveBeenCalledTimes(sends)
  f.board.mockClear()
  vi.advanceTimersByTime(14 * 60_000)
  expect(show).toHaveBeenCalledTimes(2)
  expect(f.board).not.toHaveBeenCalled()
  expect(f.send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ announce: true }))
  f.stop()
})
