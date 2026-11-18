import { onThemeChange, readTheme } from '../theme'
import { useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { X } from 'lucide-react'
import type { CoreEvent } from '../../../shared/contract'

function terminalTheme(element: HTMLElement) {
  const color = readTheme(element)
  return {
    background: color('--terminal-bg'),
    foreground: color('--text'),
    cursor: color('--ember'),
    cursorAccent: color('--terminal-bg'),
    selectionBackground: color('--ember-28'),
    black: color('--surface'),
    red: color('--danger'),
    green: color('--ok'),
    yellow: color('--warn'),
    blue: color('--terminal-blue'),
    magenta: color('--terminal-magenta'),
    cyan: color('--terminal-cyan'),
    white: color('--text'),
    brightBlack: color('--text-faint'),
    brightRed: color('--terminal-bright-red'),
    brightGreen: color('--terminal-bright-green'),
    brightYellow: color('--terminal-bright-yellow'),
    brightBlue: color('--terminal-bright-blue'),
    brightMagenta: color('--terminal-bright-magenta'),
    brightCyan: color('--terminal-bright-cyan'),
    brightWhite: color('--terminal-bright-white'),
  }
}

/** Whose folder a terminal opens in: an agent's chat, a project, or a task. */
export type TerminalTarget = { botId: string } | { projectId: string } | { taskId: string }

/** @returns the call that opens the target's terminal on the computer. */
function opener(target: TerminalTarget): (cols: number, rows: number) => Promise<string> {
  if ('taskId' in target) return (cols, rows) => window.perkos.terminal.openTask(target.taskId, cols, rows)
  return 'projectId' in target
    ? (cols, rows) => window.perkos.terminal.openProject(target.projectId, cols, rows)
    : (cols, rows) => window.perkos.terminal.open(target.botId, cols, rows)
}

/**
 * A real terminal on this computer in the target's folder, for what the
 * person does themselves, such as running a build or inspecting changes.
 * The shell ends when the panel closes.
 */
export function TerminalPanel({ target, place, note, onClose }: { target: TerminalTarget; place: string; note?: string; onClose: () => void }) {
  const targetKey = 'taskId' in target ? `task:${target.taskId}` : 'projectId' in target ? `project:${target.projectId}` : `agent:${target.botId}`
  const host = useRef<HTMLDivElement>(null)
  const [ended, setEnded] = useState(false)

  useEffect(() => {
    const element = host.current
    if (element === null) return
    const term = new Terminal({
      fontFamily: '"IBM Plex Mono", ui-monospace, monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      theme: terminalTheme(element),
      scrollback: 5000,
      allowProposedApi: false,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(element)
    const offTheme = onThemeChange(() => { term.options.theme = terminalTheme(element) })
    fit.fit()
    term.focus()

    let id: string | undefined
    let closed = false
    const waiting: string[] = []
    const offEvents = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'terminal/data' && event.terminalId === id) term.write(event.data)
      if (event.type === 'terminal/exit' && event.terminalId === id) {
        term.write('\r\n\x1b[2m[The shell ended. Close the panel and open it again for a new one.]\x1b[0m\r\n')
        setEnded(true)
      }
    })
    const typing = term.onData(data => {
      if (id === undefined) waiting.push(data)
      else void window.perkos.terminal.write(id, data)
    })
    void opener(target)(term.cols, term.rows).then(opened => {
      if (closed) {
        void window.perkos.terminal.close(opened)
        return
      }
      id = opened
      for (const data of waiting.splice(0)) void window.perkos.terminal.write(opened, data)
    }, (failure: unknown) => {
      if (closed) return
      term.write(`\x1b[2m${failure instanceof Error ? failure.message : String(failure)}\x1b[0m\r\n`)
      setEnded(true)
    })
    const sizes = new ResizeObserver(() => {
      fit.fit()
      if (id !== undefined) void window.perkos.terminal.resize(id, term.cols, term.rows)
    })
    sizes.observe(element)

    return () => {
      closed = true
      sizes.disconnect()
      typing.dispose()
      offEvents()
      offTheme()
      if (id !== undefined) void window.perkos.terminal.close(id)
      term.dispose()
    }
    // The target is read once per key; a new object for the same target keeps the shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey])

  return (
    <section className="terminal-panel" aria-label="Terminal">
      <header>
        <span className="terminal-title">Terminal</span>
        <code>{place}</code>
        {ended && <span className="terminal-ended">ended</span>}
        <button type="button" className="folder-clear" aria-label="Close the terminal" title="Close the terminal" onClick={onClose}>
          <X size={13} aria-hidden="true" />
        </button>
      </header>
      {note !== undefined && <p className="terminal-note" role="status">{note}</p>}
      <div className="terminal-host" ref={host} />
    </section>
  )
}
