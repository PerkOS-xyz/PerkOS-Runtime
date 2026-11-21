/**
 * The stable codes of `error.caught` journal lines. A code names what kind of work did not happen; the line's
 * `where` names the module and function. Codes never change meaning, so the same failure groups across versions.
 */
export const ERROR_CODES = [
  'main.uncaught', 'main.rejection', 'main.start',
  'work.reconcile', 'work.review', 'work.merge_check', 'work.tidy', 'work.pull_request', 'work.push', 'work.step',
  'merge.prepare',
  'scheduler.look', 'router.look', 'coordinator.decide',
  'sync.oplog', 'sync.knowledge',
  'link.socket', 'link.outbox', 'remote.start', 'remote.call', 'stats.read',
  'app.notify', 'app.lifecycle', 'knowledge.step', 'io.step',
  'window.render', 'window.uncaught', 'window.rejection',
] as const
export type ErrorCode = typeof ERROR_CODES[number]
export const WINDOW_ERROR_CODES: ReadonlyArray<ErrorCode> = ['window.render', 'window.uncaught', 'window.rejection']
/** The event an error is journalled as. */
export const ERROR_EVENT = 'error.caught'
