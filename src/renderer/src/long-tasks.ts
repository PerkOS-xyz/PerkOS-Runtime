import type { WindowLongTaskReport } from '../../shared/contract'

const MINUTE_MS = 60_000

export function reportLongTasks(view: () => string, report: (sample: WindowLongTaskReport) => Promise<void>): () => void {
  if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes.includes('longtask')) return () => {}

  let count = 0
  let totalMs = 0
  let maxMs = 0
  const collect = (entries: readonly PerformanceEntry[]): void => {
    for (const { duration } of entries) {
      count += 1
      totalMs += duration
      maxMs = Math.max(maxMs, duration)
    }
  }
  const observer = new PerformanceObserver(list => collect(list.getEntries()))
  observer.observe({ entryTypes: ['longtask'] })
  const timer = setInterval(() => {
    collect(observer.takeRecords())
    if (count === 0) return
    const sample: WindowLongTaskReport = { code: 'window.long_tasks', view: view(), count, totalMs, maxMs }
    count = totalMs = maxMs = 0
    void report(sample).catch(() => { /* The diagnostics bridge may have closed. */ })
  }, MINUTE_MS)
  return () => {
    clearInterval(timer)
    observer.disconnect()
  }
}
