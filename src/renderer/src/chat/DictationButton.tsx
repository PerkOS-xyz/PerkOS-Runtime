import { MIC_FALLBACK } from './voice-settings'
import { Mic } from 'lucide-react'
import { type Dictation, type Meter, useDictation, useMeter } from './useDictation'

/** The button that dictates into a box: what was said is handed over, never sent. */
export function DictationButton({ onText }: { onText: (text: string) => void }) {
  const dictation = useDictation(text => { if (text) onText(text) })
  return <DictationControl dictation={dictation} />
}

/**
 * The dictation button over a dictation someone else holds, such as a live conversation.
 * @param quiet - what went wrong is already said beside the box: the button keeps it in its tooltip only.
 */
export function DictationControl({ dictation, quiet = false, disabled = false }: { dictation: Dictation; quiet?: boolean; disabled?: boolean }) {
  if (!dictation.supported) return null
  const { state, error } = dictation
  return <span className="dictation">
    <button type="button" className="ghost" aria-label={state === 'Recording' ? 'Stop dictation' : 'Dictate'} aria-pressed={state === 'Recording'} disabled={disabled || (state !== '' && state !== 'Recording')} onClick={dictation.toggle} title={error || 'Dictate on this computer'}>
      <Mic size={18} aria-hidden="true" />
      {state === 'Recording' ? <Level meter={dictation.meter} /> : state}
    </button>
    {dictation.microphoneFallback && <span className="hint" role="status">{MIC_FALLBACK}</span>}
    {error && !quiet && <span role="alert">{error}</span>}
  </span>
}

/** The microphone's level and time. It draws itself for each frame, and nothing around it does. */
export function Level({ meter }: { meter: Meter }) {
  const { level, seconds } = useMeter(meter)
  return <><meter min={0} max={1} value={level} aria-label="Microphone level" /> {seconds.toFixed(1)} s</>
}

