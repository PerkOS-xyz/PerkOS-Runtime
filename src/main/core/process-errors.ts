import type { Log } from './log'

interface ProcessLike {
  on(event: 'uncaughtExceptionMonitor' | 'unhandledRejection', listener: (error: unknown) => void): unknown
  removeListener(event: 'uncaughtExceptionMonitor' | 'unhandledRejection', listener: (error: unknown) => void): unknown
}

/**
 * Journal the errors nobody caught in this process, as `main.uncaught` and `main.rejection`, and flush at once:
 * the process may not live to the next flush. `uncaughtExceptionMonitor` only watches, so what happens next (a
 * crash, or another listener's handling) does not change.
 * @returns a function that stops listening.
 */
export function journalProcessErrors(proc: ProcessLike, log: () => Pick<Log, 'error' | 'flush'> | undefined): () => void {
  const keep = (code: 'main.uncaught' | 'main.rejection', where: string) => (error: unknown): void => {
    try {
      const journal = log()
      if (journal === undefined) return
      journal.error(code, where, error)
      journal.flush()
    } catch { /* Journalling an error must never cause one. */ }
  }
  const uncaught = keep('main.uncaught', 'process uncaughtException')
  const rejection = keep('main.rejection', 'process unhandledRejection')
  proc.on('uncaughtExceptionMonitor', uncaught)
  proc.on('unhandledRejection', rejection)
  return () => {
    proc.removeListener('uncaughtExceptionMonitor', uncaught)
    proc.removeListener('unhandledRejection', rejection)
  }
}
