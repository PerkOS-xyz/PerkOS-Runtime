import { Mic } from 'lucide-react'
import { type Dictation, useDictation } from './useDictation'

/** The button that dictates into a box: what was said is handed over, never sent. */
export function DictationButton({ onText }: { onText: (text: string) => void }) {
  const dictation = useDictation(text => { if (text) onText(text) })
  return <DictationControl dictation={dictation} />
}

/** The dictation button over a dictation someone else holds, such as a live conversation. */
export function DictationControl({ dictation }: { dictation: Dictation }) {
  if (!dictation.supported) return null
  const { state, error, meter } = dictation
  return <span className="dictation">
    <button type="button" className="ghost" aria-label={state === 'Recording' ? 'Stop dictation' : 'Dictate'} aria-pressed={state === 'Recording'} disabled={state !== '' && state !== 'Recording'} onClick={dictation.toggle} title={error || 'Dictate on this computer'}>
      <Mic size={18} aria-hidden="true" />
      {state === 'Recording' ? <><meter min={0} max={1} value={meter.level} aria-label="Microphone level" /> {meter.seconds.toFixed(1)} s</> : state}
    </button>
    {error && <span role="alert">{error}</span>}
  </span>
}
