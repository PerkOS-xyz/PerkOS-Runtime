import { useState } from 'react'
import type { RuntimeAction } from '../../../shared/contract'

/**
 * One button of a model source. An action that removes something asks once
 * more before it acts: the first press only changes what the button says,
 * and looking away puts it back.
 */
export function RuntimeActionButton({ action, onRun }: { action: RuntimeAction; onRun: () => void }) {
  const [sure, setSure] = useState(false)
  if (action.confirm === undefined) {
    return <button type="button" className={action.primary === true ? 'primary' : 'ghost'} onClick={onRun}>{action.label}</button>
  }
  const press = (): void => {
    if (!sure) return setSure(true)
    setSure(false)
    onRun()
  }
  return <button type="button" className={sure ? 'danger' : 'ghost'} onClick={press} onBlur={() => setSure(false)}>{sure ? action.confirm : action.label}</button>
}
