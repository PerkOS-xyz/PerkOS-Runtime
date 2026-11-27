import { type JournalEvent } from '../shared/journal-events'
/**
 * Crashes are kept on this computer: Electron's crash reporter writes its dumps
 * under the data folder and never uploads them, and every window or helper
 * process that goes, every window that stops answering and every error the
 * main process did not expect gets a line in the journal. The health service
 * reads those lines into the crash list of Activity, Health.
 *
 * A window whose process went is reloaded, at most three times a minute; a
 * fourth time shows a page with a Reload button instead of a loop.
 *
 * Electron itself is passed in, so the rules here run in tests without it.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { MessageBoxOptions } from 'electron'
import { readJson, writeJson } from './core/store'
import { watchdogEvents } from './watchdog'
import type { LogFields, LogLevel } from './core/log'

/** Where the crash reporter keeps its dumps, under the data folder. They can hold memory contents: they stay here. */
export const CRASH_DUMPS = 'crashes'
/** How many times a window is reloaded in a minute before it shows the Reload page. */
export const RELOADS_PER_MINUTE = 3
const WINDOW_RECOVERY_MS = 5_000
/** The hash the window opens with after it was reloaded, and the one of the Reload page. */
export const RELOADED_HASH = 'reloaded'
export const CRASHED_HASH = 'crashed'

export interface CrashJournal {
  write(level: LogLevel, event: JournalEvent, fields?: LogFields): void
  flush(): void
}

/** The build that crashed, said with every crash so a crash that repeats after an update is seen as one cause. */
export interface CrashBuild { version: string; commit: string }

/**
 * Journals crashes. Before the core is up there is no journal yet: what
 * happens then waits, and is written when the journal is attached.
 */
export class CrashKeeper {
  private journal: CrashJournal | undefined
  private readonly waiting: Array<[LogLevel, JournalEvent, LogFields]> = []

  constructor(private readonly build: CrashBuild) {}

  attach(journal: CrashJournal): void {
    this.journal = journal
    for (const [level, event, fields] of this.waiting.splice(0)) journal.write(level, event, fields)
    journal.flush()
  }

  /**
   * One journal line, flushed at once: the process may not live to the next flush.
   * @param event - `crash.*` for a crash the Health view lists, anything else for the journal only.
   */
  record(level: LogLevel, event: JournalEvent, msg: string, data: Record<string, unknown>): void {
    const fields: LogFields = { msg, data: { ...data, version: this.build.version, commit: this.build.commit } }
    if (this.journal === undefined) {
      if (this.waiting.length < 50) this.waiting.push([level, event, fields])
      return
    }
    try {
      this.journal.write(level, event, fields)
      this.journal.flush()
    } catch { /* Keeping a crash must never cause another. */ }
  }
}

/** Journal why the app could not start, flushed at once because the exit that follows skips the core's dispose. */
export function recordStartFailure(keeper: CrashKeeper | undefined, error: unknown): void {
  try { keeper?.record('error', 'app.stopping', 'The app could not start', { reason: 'start-failed', message: String(error) }) } catch { /* The exit goes on. */ }
}

/** Report each unread recovery to the journal and to this computer's projects. */
export function reportWatchdogEvents(dataDir: string, keeper: CrashKeeper, computer: string, notify: (text: string) => void): void {
  const cursor = join(dataDir, 'watchdog', 'reported.json')
  const reported = readJson(cursor, 0)
  const events = watchdogEvents(dataDir)
  let index = typeof reported === 'number' && Number.isInteger(reported) && reported >= 0 && reported <= events.length ? reported : 0
  for (const event of events.slice(index)) {
    const minutes = Math.max(1, Math.floor((event.silentMs ?? 0) / 60_000))
    const message = event.kind === 'hung'
      ? `The app on ${computer} stopped answering for ${minutes} minutes and was restarted. Tasks that were running start again from their folders.`
      : event.kind === 'ended'
        ? `The app on ${computer} ended by itself and was started again.`
        : `The app on ${computer} stopped trying to restart after two restarts in an hour.`
    keeper.record('warn', event.kind === 'gave_up' ? 'watchdog.gave_up' : 'watchdog.restarted', message, { ...event, ...(event.kind === 'ended' ? { silentMs: 0 } : {}) })
    notify(message)
    writeJson(cursor, ++index)
  }
}

/**
 * Allows a reload while fewer than `limit` happened in the last `windowMs`.
 * @returns whether this one may reload, counting it when it may.
 */
export function reloadLimit(limit = RELOADS_PER_MINUTE, windowMs = 60_000): (now?: number) => boolean {
  const times: number[] = []
  return (now = Date.now()) => {
    while (times.length > 0 && now - times[0]! >= windowMs) times.shift()
    if (times.length >= limit) return false
    times.push(now)
    return true
  }
}

interface ReporterApp { setPath(name: 'crashDumps', path: string): void }
interface Reporter { start(options: { uploadToServer: boolean; submitURL?: string; compress?: boolean }): void }

/**
 * Start the crash reporter with its dumps in the data folder and uploads off.
 * Call it before the app is ready.
 * @returns the folder of the dumps.
 */
export function startCrashReporter(app: ReporterApp, reporter: Reporter, dataDir: string): string {
  const dir = join(dataDir, CRASH_DUMPS)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  app.setPath('crashDumps', dir)
  // No submitURL: nothing leaves this computer.
  reporter.start({ uploadToServer: false, compress: true })
  return dir
}

function errorText(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: error.message || error.name, ...(error.stack === undefined ? {} : { stack: error.stack.split('\n').slice(0, 6).join('\n') }) }
  return { message: String(error) }
}

type TerminalStream = 'stdout' | 'stderr'
type ErrorStream = { on(event: 'error', listener: (error: unknown) => void): unknown }
interface ProcessLike extends Record<TerminalStream, ErrorStream> {
  on(event: 'uncaughtException' | 'unhandledRejection', listener: (error: unknown) => void): unknown
}
interface ChildGone { type: string; reason: string; exitCode: number; name?: string; serviceName?: string }
interface AppLike { on(event: 'child-process-gone', listener: (event: unknown, details: ChildGone) => void): unknown }

let recordTerminalLoss: ((stream: TerminalStream, code: string) => void) | undefined

function handleTerminalError(stream: TerminalStream, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code !== 'EIO' && code !== 'EPIPE') throw error
  recordTerminalLoss?.(stream, code)
}

/** A console implementation can also throw synchronously while writing to a closed terminal. */
export function guardConsoleWrite(stream: TerminalStream, write: () => void): void {
  try { write() } catch (error) { handleTerminalError(stream, error) }
}

/** The main process's uncaught errors and helper processes that went. A helper that ended by itself is no crash. */
export function guardProcess(keeper: CrashKeeper, proc: ProcessLike, app: AppLike): void {
  let terminalLossRecorded = false
  recordTerminalLoss = (stream, code) => {
    if (terminalLossRecorded) return
    terminalLossRecorded = true
    keeper.record('warn', 'app.terminal_lost', 'The app could not write to its terminal', { stream, code })
  }
  proc.stdout.on('error', error => handleTerminalError('stdout', error))
  proc.stderr.on('error', error => handleTerminalError('stderr', error))
  proc.on('uncaughtException', error => keeper.record('error', 'crash.main_error', 'The app hit an error it did not expect', { kind: 'main_error', ...errorText(error) }))
  proc.on('unhandledRejection', error => keeper.record('error', 'crash.main_error', 'The app hit an error it did not expect', { kind: 'main_error', ...errorText(error) }))
  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return
    const name = details.name ?? details.serviceName
    keeper.record('error', 'crash.child_gone', `A helper process (${details.type}) stopped: ${details.reason}`, {
      kind: 'child_gone', reason: details.reason, exitCode: details.exitCode, process: details.type, ...(name === undefined ? {} : { name }),
    })
  })
}

interface GoneDetails { reason: string; exitCode: number }
export interface WindowLike {
  isDestroyed(): boolean
  on(event: 'unresponsive' | 'responsive' | 'closed', listener: () => void): unknown
  webContents: {
    forcefullyCrashRenderer(): void
    on(event: 'render-process-gone', listener: (event: unknown, details: GoneDetails) => void): unknown
    loadURL(url: string): Promise<void>
  }
}

interface WindowGuardOptions {
  showHangNotice(options: MessageBoxOptions): Promise<unknown>
  recoveryUrl?: string
  allowReload?: () => boolean
}

/** Warn from the main process when a window stops answering, and reload windows with a recovery URL. */
export function guardWindow(keeper: CrashKeeper, window: WindowLike, options: WindowGuardOptions): void {
  const page = options.recoveryUrl?.split('#')[0]
  const allow = options.allowReload ?? reloadLimit()
  let hang: { notice: AbortController | undefined; timer?: ReturnType<typeof setTimeout> } | undefined
  let recovering = false
  const cancel = (): void => {
    const previous = hang
    hang = undefined
    clearTimeout(previous?.timer)
    previous?.notice?.abort()
  }
  const showHangNotice = async (notice: AbortController): Promise<void> => {
    try {
      await options.showHangNotice({
        type: 'warning',
        title: 'PerkOS Runtime',
        message: 'This PerkOS window isn’t responding.',
        detail: page === undefined
          ? 'The warning will close when the window responds again.'
          : 'PerkOS will reload this window if it stays unresponsive.',
        buttons: ['OK'],
        signal: notice.signal,
      })
    } catch (error) {
      keeper.record('warn', 'error.caught', 'Could not show the window hang notice', { code: 'app.notify', where: 'guardWindow', message: String(error) })
    } finally {
      if (hang?.notice === notice) hang.notice = undefined
    }
  }
  window.webContents.on('render-process-gone', (_event, details) => {
    cancel()
    const hung = recovering
    recovering = false
    // The window closing on purpose is no crash.
    if (page === undefined || details.reason === 'clean-exit' || window.isDestroyed()) return
    const reload = allow()
    keeper.record('error', 'crash.window_gone', hung ? 'The window stopped answering' : `The window stopped: ${details.reason}`, { kind: 'window_gone', reason: hung ? 'unresponsive' : details.reason, exitCode: details.exitCode, action: reload ? 'reloaded' : 'reload_page' })
    void window.webContents.loadURL(`${page}#${reload ? RELOADED_HASH : CRASHED_HASH}`).catch(() => { /* Silent: a window that cannot load stays as it is; the crash is already recorded above. */ })
  })
  window.on('unresponsive', () => {
    if (hang !== undefined || recovering || window.isDestroyed()) return
    keeper.record('warn', 'window.unresponsive', 'The window stopped answering', {})
    const notice = new AbortController()
    hang = { notice }
    if (page !== undefined) {
      hang.timer = setTimeout(() => {
        if (window.isDestroyed()) return
        recovering = true
        // A navigation can stall in the hung process. End it so the existing recovery loads in a fresh one.
        window.webContents.forcefullyCrashRenderer()
      }, WINDOW_RECOVERY_MS)
    }
    void showHangNotice(notice)
  })
  window.on('responsive', () => {
    if (hang === undefined || recovering) return
    cancel()
    keeper.record('info', 'window.responsive', 'The window answers again', {})
  })
  window.on('closed', cancel)
}
