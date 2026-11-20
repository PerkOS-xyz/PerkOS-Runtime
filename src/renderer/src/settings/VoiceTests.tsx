import { useEffect, useRef, useState } from 'react'
import { Mic, Volume2 } from 'lucide-react'
import type { SpokenLanguage } from '../../../shared/live-talk'
import { Level } from '../chat/DictationButton'
import { canSpeak, speak } from '../chat/speak'
import { useDictation } from '../chat/useDictation'
import { voiceMuted } from '../chat/voice-settings'

/** How long a test waits for a first sound before it stops by itself, and how loud counts as one. */
export const SILENCE_SECONDS = 6
const SOUND_LEVEL = 0.03

/**
 * Settings, Voice: say something and read what the app understood. It goes the way the microphone button goes, with
 * the same model, so what is read here is what a dictation would have written.
 */
export function MicrophoneTest() {
  const [heard, setHeard] = useState<string>()
  const dictation = useDictation(text => setHeard(text))
  const { state, error, meter } = dictation
  const recording = state === 'Recording'
  const toggle = useRef(dictation.toggle)
  toggle.current = dictation.toggle
  // A recording ends by itself once someone spoke and paused. A microphone that picks up nothing would leave the
  // test waiting, which is the case it is here to show: with no sound at all it is stopped and read, and says so.
  useEffect(() => {
    if (!recording) return
    let loudest = 0
    const unwatch = meter.subscribe(() => { loudest = Math.max(loudest, meter.get().level) })
    const timer = window.setTimeout(() => { if (loudest < SOUND_LEVEL) toggle.current() }, SILENCE_SECONDS * 1000)
    return () => { unwatch(); window.clearTimeout(timer) }
  }, [recording, meter])
  if (!dictation.supported) return null
  return <section className="settings-section voice-test" aria-label="Test the microphone">
    <h3>Test the microphone</h3>
    <p>Say a sentence, then pause, and read what the app understood. It uses the voice model above. With no sound in the first {SILENCE_SECONDS} seconds the test stops.</p>
    <div className="voice-test-row">
      <button type="button" className="ghost" aria-pressed={recording} disabled={state !== '' && !recording} onClick={() => { if (!recording) setHeard(undefined); dictation.toggle() }}>
        <Mic size={16} aria-hidden="true" />{recording ? 'Stop and read' : 'Start the test'}
      </button>
      {recording ? <span className="hint"><Level meter={dictation.meter} /></span> : state !== '' && <span className="hint" role="status">{state}</span>}
    </div>
    {heard !== undefined && state === '' && !error && (heard === ''
      ? <p className="hint" role="status">Nothing was heard. If you spoke, check which microphone the system uses for input, and try again.</p>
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
  useEffect(() => {
    // The system hands over its voices a moment after it is first asked: asked now, they are there at the first press.
    try { if (canSpeak()) window.speechSynthesis.getVoices?.() } catch { /* The press asks again. */ }
    // Leaving the page stops it.
    return () => hush.current?.()
  }, [])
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
    }, language)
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
      {voiceMuted() && <p className="hint">In live conversations the voice is off now, so answers come in text. Press Mute on Home or Voice off in the project panel to hear Sparky again.</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section>
}
