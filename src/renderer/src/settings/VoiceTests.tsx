import { useEffect, useRef, useState } from 'react'
import { Mic, Volume2 } from 'lucide-react'
import type { SpokenLanguage } from '../../../shared/live-talk'
import { Level } from '../chat/DictationButton'
import { canSpeak, speak } from '../chat/speak'
import { useDictation } from '../chat/useDictation'
import { voiceMuted } from '../chat/voice-settings'

/**
 * Settings, Voice: say something and read what the app understood. It goes the way the microphone button goes, with
 * the same model, so what is read here is what a dictation would have written.
 */
export function MicrophoneTest() {
  const [heard, setHeard] = useState<string>()
  const dictation = useDictation(text => setHeard(text))
  if (!dictation.supported) return null
  const { state, error } = dictation
  const recording = state === 'Recording'
  return <section className="settings-section voice-test" aria-label="Test the microphone">
    <h3>Test the microphone</h3>
    <p>Say a sentence, then pause, and read what the app understood. It uses the voice model above.</p>
    <div className="voice-test-row">
      <button type="button" className="ghost" aria-pressed={recording} disabled={state !== '' && !recording} onClick={() => { if (!recording) setHeard(undefined); dictation.toggle() }}>
        <Mic size={16} aria-hidden="true" />{recording ? 'Stop and read' : 'Start the test'}
      </button>
      {recording ? <span className="hint"><Level meter={dictation.meter} /></span> : state !== '' && <span className="hint" role="status">{state}</span>}
    </div>
    {heard !== undefined && state === '' && !error && (heard === ''
      ? <p className="hint" role="status">Nothing was heard. Check which microphone the system uses for input, and try again.</p>
      : <p className="voice-heard" role="status"><span className="hint">The app understood:</span> {heard}</p>)}
    {error && <p role="alert">{error}</p>}
  </section>
}

/** What is said to try the voice, in each language the app speaks. */
export const VOICE_SAMPLES: Record<SpokenLanguage, { label: string; text: string }> = {
  en: { label: 'Play in English', text: 'Hello. This is the voice that answers you out loud in a live conversation.' },
  es: { label: 'Play in Spanish', text: 'Hola. Esta es la voz que te responde cuando hablamos en vivo.' },
}

/** Settings, Voice: hear the voice that says the answers of a live conversation, in each of its languages. */
export function VoiceSample() {
  const [playing, setPlaying] = useState<SpokenLanguage>()
  const [voice, setVoice] = useState('')
  const [error, setError] = useState('')
  const hush = useRef<(() => void) | undefined>(undefined)
  // Leaving the page stops it.
  useEffect(() => () => hush.current?.(), [])
  const stop = (): void => { hush.current?.(); hush.current = undefined; setPlaying(undefined) }
  const play = (language: SpokenLanguage): void => {
    hush.current?.()
    setError('')
    setVoice('')
    setPlaying(language)
    hush.current = speak(VOICE_SAMPLES[language].text, () => { hush.current = undefined; setPlaying(undefined) }, (step, detail) => {
      if (step === 'speak-start') setVoice(String(detail.voice))
      else if (step === 'speak-error') setError(`The voice could not play (${String(detail.code)}).`)
      else if (step === 'speak-left-behind') setError('The voice did not finish, so it was stopped.')
    })
  }
  return <section className="settings-section voice-test" aria-label="Hear the voice">
    <h3>Hear the voice</h3>
    {!canSpeak() ? <p>This computer has no voice to speak with, so answers in a live conversation stay in text.</p> : <>
      <p>In a live conversation the answers are said out loud with this computer&apos;s own voice. Play a sentence to hear it.</p>
      <div className="voice-test-row">
        {(Object.keys(VOICE_SAMPLES) as SpokenLanguage[]).map(language => (
          <button key={language} type="button" className="ghost" aria-pressed={playing === language} onClick={() => playing === language ? stop() : play(language)}>
            <Volume2 size={16} aria-hidden="true" />{playing === language ? 'Stop' : VOICE_SAMPLES[language].label}
          </button>
        ))}
      </div>
      {voice !== '' && !error && <p className="hint" role="status">{voice === 'the system picks' ? 'The system chose the voice.' : `Voice: ${voice}.`}</p>}
      {voiceMuted() && <p className="hint">In live conversations the voice is off now, so answers come in text. The Voice off button there turns it on.</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section>
}
