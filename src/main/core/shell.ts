/**
 * Run one shell command from a project's repository in a folder, keeping the
 * end of what it prints. Stopping kills the command and everything it started.
 */
import { agentEnvironment } from './agent-env'
import { execFile, spawn } from 'node:child_process'
import { join } from 'node:path'

export interface ShellResult {
  /** The exit code, or null when a signal ended it. */
  code: number | null
  signal: NodeJS.Signals | null
  /** The last lines it printed, stdout and stderr together. */
  output: string
  /** It ran longer than allowed and was stopped. */
  timedOut: boolean
}

/** The most output kept, so a command that prints a lot stays cheap. */
const KEEP_CHARS = 16_384
const KEEP_LINES = 50

/**
 * @param options.command - a shell command line or an exact executable and arguments.
 * @param options.cwd - the folder it runs in.
 * @param options.env - variables the caller gives the command. They are added to the app's environment, which
 * goes without the variables that hold a secret and without the app's own build mode (see `agentEnvironment`).
 * @param options.signal - stops the command; the promise rejects with its reason.
 * @param options.timeoutMs - stops the command after this long; it resolves with `timedOut`.
 * @param options.onLine - hears every line it prints, stdout and stderr each in order, also the ones `output` no
 * longer keeps. A line longer than `output` keeps is heard by its start.
 * @returns how it ended and what it printed last.
 */
export function runShell(options: { command: string; cwd: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; onLine?: (line: string) => void }): Promise<ShellResult> {
  return runCommand(options, [options.command], true)
}

export function runArgv(argv: readonly [string, ...string[]], options: { cwd: string; signal: AbortSignal; timeoutMs: number }): Promise<ShellResult> {
  return runCommand(options, argv, false)
}

async function runCommand(options: Omit<Parameters<typeof runShell>[0], 'command'>, [file, ...args]: readonly [string, ...string[]], shell: boolean): Promise<ShellResult> {
  const { cwd, env = {}, signal, timeoutMs, onLine } = options
  signal?.throwIfAborted()
  let output = ''
  const append = (chunk: string): void => {
    // Bound memory even when a command prints a very long line.
    output = (output + chunk).slice(-KEEP_CHARS).split('\n').slice(-KEEP_LINES).join('\n')
  }
  const pending = { stdout: '', stderr: '' }
  const hear = (stream: keyof typeof pending) => (chunk: string): void => {
    append(chunk)
    if (onLine === undefined) return
    const lines = (pending[stream] + chunk).split('\n')
    pending[stream] = lines.pop()!.slice(0, KEEP_CHARS)
    for (const line of lines) onLine(line)
  }
  const flush = (): void => {
    for (const stream of ['stdout', 'stderr'] as const) if (pending[stream] !== '') onLine?.(pending[stream])
  }
  // What the caller adds is its own to give; the app's environment goes without its secrets.
  const isolated = agentEnvironment()
  Object.assign(isolated.env, env, { GH_TOKEN: isolated.env.GH_TOKEN, GH_CONFIG_DIR: isolated.env.GH_CONFIG_DIR })
  try {
    return await new Promise<ShellResult>((resolve, reject) => {
      const child = spawn(file, args, {
        shell,
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: isolated.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let timedOut = false
      child.stdout.setEncoding('utf8').on('data', hear('stdout'))
      child.stderr.setEncoding('utf8').on('data', hear('stderr'))
      let stopping = false
      const kill = (): void => {
        if (child.pid === undefined || stopping) return
        stopping = true
        if (process.platform === 'win32') {
          const taskkill = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe')
          execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 5_000 }, error => {
            if (!error) return
            child.kill('SIGKILL')
            // If the parent already exited, its descendants may still hold these pipes open.
            child.stdout.destroy()
            child.stderr.destroy()
          })
          return
        }
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error)
        }
      }
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        timedOut = true
        kill()
      }, timeoutMs)
      signal?.addEventListener('abort', kill, { once: true })
      child.once('error', error => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', kill)
        reject(error)
      })
      child.once('close', (code, exitSignal) => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', kill)
        if (signal?.aborted === true) return reject(signal.reason)
        flush()
        resolve({ code, signal: exitSignal, output, timedOut })
      })
      if (signal?.aborted === true) kill()
    })
  } finally { isolated.dispose() }
}
