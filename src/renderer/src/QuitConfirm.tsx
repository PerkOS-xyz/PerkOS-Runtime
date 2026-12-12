import { useEffect, useState } from 'react'
import type { DesktopVisibility } from './visible-polling'

declare global {
  interface Window {
    runtimeLifecycle?: DesktopVisibility & {
      confirmStartup?: (interactive: boolean) => void
      onQuit: (listener: (count: number | null) => void) => () => void
      answer: (accepted: boolean) => void
      /** A menu of the app asked for a place in the window: `settings` or `help`. */
      onGo?: (listener: (place: string) => void) => () => void
    }
  }
}

/** Uses the same modal and focus behavior as Close cycle. Only the desktop can quit. */
export function QuitConfirm() {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => window.runtimeLifecycle?.onQuit(setCount), [])
  if (count === null) return null
  const answer = (accepted: boolean): void => {
    setCount(null)
    window.runtimeLifecycle?.answer(accepted)
  }
  return <dialog className="dialog close-cycle-confirm" aria-labelledby="quit-title"
    ref={element => { if (element && !element.open) element.showModal() }}
    onCancel={event => { event.preventDefault(); answer(false) }}>
    <h2 id="quit-title">Quit PerkOS Runtime?</h2>
    <p>{count} tasks are running here. Quit stops them.</p>
    <div className="dialog-actions">
      <button type="button" className="ghost" autoFocus onClick={() => answer(false)}>Cancel</button>
      <button type="button" className="primary" onClick={() => answer(true)}>Quit anyway</button>
    </div>
  </dialog>
}
