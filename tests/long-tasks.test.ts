import { afterEach, expect, it, vi } from 'vitest'
import { reportLongTasks } from '../src/renderer/src/long-tasks'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('reports once per nonempty minute with the current view and resets the totals', () => {
  vi.useFakeTimers()
  let deliver!: PerformanceObserverCallback
  const observe = vi.fn()
  const takeRecords = vi.fn<() => PerformanceEntry[]>().mockReturnValue([])
  const disconnect = vi.fn()
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = ['longtask']
    constructor(callback: PerformanceObserverCallback) { deliver = callback }
    observe = observe
    takeRecords = takeRecords
    disconnect = disconnect
  })
  const view = vi.fn().mockReturnValue('board')
  const report = vi.fn().mockResolvedValue(undefined)
  const stop = reportLongTasks(view, report)
  const emit = (...durations: number[]): void => {
    deliver({ getEntries: () => durations.map(duration => ({ duration })) } as PerformanceObserverEntryList, {} as PerformanceObserver)
  }
  expect(observe).toHaveBeenCalledWith({ entryTypes: ['longtask'] })
  vi.advanceTimersByTime(60_000)
  expect(report).not.toHaveBeenCalled()
  emit(54)
  emit(70, 90)
  vi.advanceTimersByTime(59_999)
  expect(report).not.toHaveBeenCalled()
  takeRecords.mockReturnValueOnce([{ duration: 55 } as PerformanceEntry])
  vi.advanceTimersByTime(1)
  expect(report.mock.calls).toEqual([[{ code: 'window.long_tasks', view: 'board', count: 4, totalMs: 269, maxMs: 90 }]])
  vi.advanceTimersByTime(60_000)
  expect(report).toHaveBeenCalledTimes(1)
  view.mockReturnValue('settings')
  emit(60)
  vi.advanceTimersByTime(60_000)
  expect(report).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenLastCalledWith({ code: 'window.long_tasks', view: 'settings', count: 1, totalMs: 60, maxMs: 60 })
  stop()
  expect(disconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
