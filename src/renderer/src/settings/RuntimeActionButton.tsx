import { useEffect, useState, type MouseEvent } from 'react'
import type { RuntimeAction } from '../../../shared/contract'

/** How long a button stays asking before it goes back by itself. */
const ASKING_MS = 6000

/**
 * One button of a model source. An action that removes something asks once
 * more before it acts: the first press only changes what the button says.
 * Looking away, pressing Escape or waiting a few seconds puts it back, so a
 * press much later is a first press again.
 *
 * @param name - what a screen reader calls it, when the visible label alone does not say enough.
 */
export function RuntimeActionButton({ action, onRun, name }: { action: RuntimeAction; onRun: () => void; name?: string }) {
  const [sure, setSure] = useState(false)
  // It cannot stay asking forever: a press that arrived without focus never gets the blur that puts it back.
  useEffect(() => {
    if (!sure) return undefined
    const timer = window.setTimeout(() => setSure(false), ASKING_MS)
    return () => window.clearTimeout(timer)
  }, [sure])

  if (action.confirm === undefined) {
    return <button type="button" className={action.primary === true ? 'primary' : 'ghost'} aria-label={name} onClick={onRun}>{action.label}</button>
  }
  const press = (event: MouseEvent<HTMLButtonElement>): void => {
    if (!sure) {
      // However the press came, the button holds the focus while it asks, so moving on resets it.
      event.currentTarget.focus()
      setSure(true)
      return
    }
    setSure(false)
    onRun()
  }
  return (
    <button
      type="button"
      className={sure ? 'danger' : 'ghost'}
      aria-label={sure ? undefined : name}
      onClick={press}
      onBlur={() => setSure(false)}
      onKeyDown={event => { if (event.key === 'Escape') setSure(false) }}
    >
      {sure ? action.confirm : action.label}
    </button>
  )
}
