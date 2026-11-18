import { WINDOW_ERROR_CODES, type ErrorCode } from '../../shared/error-codes'
import type { Log } from './log'

/** How many window reports are journalled in a minute: a view that fails in a loop must not fill the journal. */
export const WINDOW_REPORTS_PER_MINUTE = 20
const MESSAGE_CHARS = 300
const COMPONENTS = 20
const NAME_CHARS = 60

/**
 * The journalling of diagnostics the window reports (`diagnostics.report`). For errors, only a code from the window's own list, a
 * short view name, the message cut to 300 characters and component names are kept: no props, no stack of the page.
 * @returns a function that takes one report; it never throws and returns whether the report was written.
 */
export function windowErrors(log: () => Pick<Log, 'error' | 'write'> | undefined, now: () => number = Date.now): (report: unknown) => boolean {
  const times: number[] = []
  return report => {
    try {
      const asked = typeof report === 'object' && report !== null ? report as Record<string, unknown> : {}
      const view = typeof asked['view'] === 'string' ? asked['view'].slice(0, NAME_CHARS) : 'unknown'
      if (asked['code'] === 'window.long_tasks') {
        const { count, totalMs, maxMs } = asked
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
          || typeof maxMs !== 'number' || !Number.isFinite(maxMs) || maxMs < 0
          || typeof totalMs !== 'number' || !Number.isFinite(totalMs) || totalMs < maxMs) return false
        log()?.write('info', 'window.long_tasks', { data: { view, count, totalMs, maxMs } })
        return true
      }
      const code = WINDOW_ERROR_CODES.find(each => each === asked['code'])
      if (code === undefined) return false
      const at = now()
      while (times.length > 0 && at - times[0]! >= 60_000) times.shift()
      if (times.length >= WINDOW_REPORTS_PER_MINUTE) return false
      times.push(at)
      const message = typeof asked['message'] === 'string' ? asked['message'].slice(0, MESSAGE_CHARS) : ''
      const components = Array.isArray(asked['components'])
        ? asked['components'].filter((name): name is string => typeof name === 'string').slice(0, COMPONENTS).map(name => name.slice(0, NAME_CHARS))
        : []
      const error = new Error(message)
      error.name = 'WindowError'
      // The window's stack is not kept; the place is the view.
      delete error.stack
      log()?.error(code as ErrorCode, `window ${view}`, error, { extra: { view, components } })
      return true
    } catch { return false }
  }
}
