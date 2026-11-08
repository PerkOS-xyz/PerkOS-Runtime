import { useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { X } from 'lucide-react'
import type { CoreEvent } from '../../../shared/contract'

const THEME = {
  background: '#0f0b0a',
  foreground: '#f4ebe4',
  cursor: '#ff6a2b',
  cursorAccent: '#0f0b0a',
  selectionBackground: 'rgba(255, 106, 43, 0.28)',
  black: '#1b1512',
  red: '#ff7a6b',
  green: '#7fd6a3',
  yellow: '#f2c063',
  blue: '#8ab4ff',
  magenta: '#e39cff',
  cyan: '#7fd6d6',
  white: '#f4ebe4',
  brightBlack: '#6f6158',
  brightRed: '#ff9a8d',
  brightGreen: '#a5e8c1',
  brightYellow: '#ffd98e',
  brightBlue: '#b0ccff',
  brightMagenta: '#efc0ff',
  brightCyan: '#a8eaea',
  brightWhite: '#ffffff',
}

/**
 * A real terminal on this computer, in the agent's folder (or the home
 * folder), for what the person does themselves: a sign-in, a password, a
 * look around. The shell ends when the panel closes.
 */
export function TerminalPanel({ botId, place, onClose }: { botId: string; place: string; onClose: () => void }) {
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
      theme: THEME,
      scrollback: 5000,
      allowProposedApi: false,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(element)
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
    void window.perkos.terminal.open(botId, term.cols, term.rows).then(opened => {
      if (closed) {
        void window.perkos.terminal.close(opened)
        return
      }
      id = opened
      for (const data of waiting.splice(0)) void window.perkos.terminal.write(opened, data)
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
      if (id !== undefined) void window.perkos.terminal.close(id)
      term.dispose()
    }
  }, [botId])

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
      <div className="terminal-host" ref={host} />
    </section>
  )
}
