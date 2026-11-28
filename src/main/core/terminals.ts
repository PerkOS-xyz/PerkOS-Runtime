/**
 * The `terminals` service: real terminals on this computer for the person,
 * opened from an agent's chat in its folder. They run the person's own login
 * shell with no sandbox, because the person types in them; agents do not.
 * Output goes out as `terminal/data` events; every terminal ends when the
 * app quits.
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { type Context, Service } from '@deepseek-ai/cordis'
import { type IPty, spawn } from 'node-pty'
import { projectEnvironment } from './project-env'

declare module '@deepseek-ai/cordis' {
  interface Context {
    terminals: Terminals
  }
  interface Events {
    /** A terminal printed something. */
    'terminal/data'(terminalId: string, data: string): void
    /** A terminal's shell ended. */
    'terminal/exit'(terminalId: string, code: number): void
  }
}

/** The person's shell, as their terminal app would start it. */
function shell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: process.env['ComSpec'] || 'cmd.exe', args: [] }
  return { file: process.env['SHELL'] ?? '/bin/zsh', args: ['-l'] }
}

/**
 * The app's environment without what belongs to Electron or the app itself, its build mode included: what the
 * person runs in a terminal installs and tests a project as their own terminal app would.
 */
export function environment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(projectEnvironment())) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key
    if (value === undefined || name.startsWith('ELECTRON_') || name.startsWith('VITE_') || name === 'NODE_OPTIONS') continue
    env[key] = value
  }
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
}

export class Terminals extends Service {
  private readonly open_ = new Map<string, IPty>()

  constructor(ctx: Context) {
    super(ctx, 'terminals')
    ctx.effect(() => () => {
      for (const pty of this.open_.values()) pty.kill()
      this.open_.clear()
    })
  }

  /**
   * Start a terminal.
   * @param cwd - where it starts; the home folder when undefined.
   * @param cols - columns.
   * @param rows - rows.
   * @returns the terminal's id.
   */
  open(cwd: string | undefined, cols: number, rows: number): string {
    const id = randomUUID()
    const { file, args } = shell()
    const pty = spawn(file, args, { name: 'xterm-256color', cwd: cwd ?? homedir(), cols: Math.max(cols, 20), rows: Math.max(rows, 4), env: environment() })
    this.open_.set(id, pty)
    pty.onData(data => this.ctx.emit('terminal/data', id, data))
    pty.onExit(({ exitCode }) => {
      this.open_.delete(id)
      this.ctx.emit('terminal/exit', id, exitCode)
    })
    return id
  }

  /** @param id - a terminal. @param data - what the person typed. */
  write(id: string, data: string): void {
    this.open_.get(id)?.write(data)
  }

  /** @param id - a terminal. @param cols - columns. @param rows - rows. */
  resize(id: string, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.open_.get(id)?.resize(cols, rows)
  }

  /** @param id - a terminal; its shell is ended. */
  close(id: string): void {
    this.open_.get(id)?.kill()
    this.open_.delete(id)
  }
}
