import { useEffect, useRef, useState } from 'react'
import { Mic, Volume2 } from 'lucide-react'
import type { MicrophonePermission } from '../../../shared/speech'
import type { SpokenLanguage } from '../../../shared/live-talk'
import { Level } from '../chat/DictationButton'
import { canSpeak, speak } from '../chat/speak'
import { useDictation, type Meter } from '../chat/useDictation'
import {
  MIC_ACCESS_HELP, MIC_FALLBACK, SYSTEM_MIC, microphoneChoice, microphonePermission, savedVoice,
  setMicrophoneChoice, setSavedVoice, voiceMatches, voiceMuted,
} from '../chat/voice-settings'
import { SettingRow, SettingSelect } from './SettingControls'

export type VoiceTestShot = 'idle' | 'listening' | 'silent'

const shotMic = 'Studio Display Microphone'
const shotLevel = { level: 0.58, seconds: 2.4 }
const shotMeter: Meter = { get: () => shotLevel, subscribe: () => () => {} }
const systemMic = { value: '', label: SYSTEM_MIC }

function permissionMessage(permission: MicrophonePermission): string {
  if (permission === 'denied' || permission === 'restricted') return `Microphone access is denied. ${MIC_ACCESS_HELP}`
  if (permission === 'granted') return 'Microphone access is allowed.'
  if (permission === 'prompt' || permission === 'not-determined') return 'Microphone access is awaiting permission.'
  return 'Microphone permission could not be checked.'
}

/** How long a test waits for a first sound before it stops by itself, and how loud counts as one. */
export const SILENCE_SECONDS = 6
const SOUND_LEVEL = 0.03

/**
 * Settings, Voice: say something and read what the app understood. It goes the way the microphone button goes, with
 * the same model, so what is read here is what a dictation would have written.
 */
export function MicrophoneTest({ shot }: { shot?: VoiceTestShot }) {
  const [heard, setHeard] = useState<string | undefined>(shot === 'silent' ? '' : undefined)
  const [choice, setChoice] = useState(microphoneChoice)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>()
  const [testTarget, setTestTarget] = useState(SYSTEM_MIC)
  const [permission, setPermission] = useState<MicrophonePermission>('granted')
  const dictation = useDictation(text => setHeard(text))
  const { state, error, meter } = dictation
  const microphone = shot ? shotMic : dictation.microphone || SYSTEM_MIC
  const recording = state === 'Recording' || shot === 'listening'

  useEffect(() => {
    if (!dictation.supported || shot) return
    const media = navigator.mediaDevices
    let current = true
    let request = 0
    const refresh = async () => {
      const latest = ++request
      try {
        const available = await media?.enumerateDevices?.()
        if (current && latest === request && available) setDevices(available)
      } catch { /* A later device change or recording can refresh the list. */ }
    }
    void refresh()
    media?.addEventListener?.('devicechange', refresh)
    return () => { current = false; media?.removeEventListener?.('devicechange', refresh) }
  }, [dictation.supported, recording, shot])

  useEffect(() => {
    if (heard !== '' || shot) return
    let current = true
    void microphonePermission().then(result => {
      if (current) setPermission(result === 'unknown' ? 'granted' : result)
    })
    return () => { current = false }
  }, [heard, shot])

  const inputs = shot ? [{ value: 'studio', label: shotMic }] : (devices ?? [])
    .filter(device => device.kind === 'audioinput' && device.deviceId && !['default', 'communications'].includes(device.deviceId))
    .map((device, index) => ({ value: device.deviceId, label: device.label || `Microphone ${index + 1}` }))
  const selected = inputs.find(input => input.value === (shot ? 'studio' : choice))
  // Without permission the system can hide all device IDs. Only report a missing device when the list is identifiable.
  const missing = Boolean(choice && !selected && devices?.some(device => device.kind === 'audioinput' && device.deviceId))
  const toggle = useRef(dictation.toggle)
  toggle.current = dictation.toggle
  // A recording ends by itself once someone spoke and paused. A microphone that picks up nothing would leave the
  // test waiting, which is the case it is here to show: with no sound at all it is stopped and read, and says so.
  useEffect(() => {
    if (!recording || shot) return
    let loudest = 0
    const unwatch = meter.subscribe(() => { loudest = Math.max(loudest, meter.get().level) })
    const timer = window.setTimeout(() => { if (loudest < SOUND_LEVEL) toggle.current() }, SILENCE_SECONDS * 1000)
    return () => { unwatch(); window.clearTimeout(timer) }
  }, [recording, meter, shot])
  if (!dictation.supported) return null
  return <section className="settings-section voice-test" aria-label="Test the microphone">
    <h3>Test the microphone</h3>
    <p>Say a sentence, then pause, and read what the app understood. It uses the voice model above. With no sound in the first {SILENCE_SECONDS} seconds the test stops.</p>
    <SettingRow label="Microphone" help={devices?.some(device => device.kind === 'audioinput' && !device.deviceId)
      ? 'Start the test and allow microphone access to see the available inputs.'
      : 'Used for the test, dictation, and live conversations.'}>
      <SettingSelect label="Microphone" value={selected?.value ?? ''} options={[systemMic, ...inputs]} disabled={state !== ''}
        onChange={value => { setMicrophoneChoice(value); setChoice(value) }} />
    </SettingRow>
    {(missing || (choice && dictation.microphoneFallback)) && <p className="hint" role="status">{MIC_FALLBACK}</p>}
    <div className="voice-test-row">
      <button type="button" className="ghost" aria-pressed={recording} disabled={state !== '' && !recording} onClick={() => {
        if (!recording) { setHeard(undefined); setPermission('granted'); setTestTarget(selected?.label ?? SYSTEM_MIC) }
        dictation.toggle()
      }}>
        <Mic size={16} aria-hidden="true" />{recording ? 'Stop and read' : 'Start the test'}
      </button>
      {recording ? <span className="hint voice-listening">Listening on {microphone} <Level meter={shot ? shotMeter : meter} /></span> : state !== '' && <span className="hint" role="status">{state}</span>}
    </div>
    {heard !== undefined && state === '' && !error && (heard === ''
      ? <p className="hint voice-silence" role="status">Nothing was heard. Used {microphone}. {permissionMessage(permission)}</p>
      : <p className="voice-heard" role="status"><span className="hint">The app understood:</span> {heard}</p>)}
    {error && <p role="alert">{dictation.microphoneDenied
      ? `Nothing was heard. Could not open ${testTarget}. ${permissionMessage('denied')}`
      : error}</p>}
  </section>
}

/** What is said to try the voice, in each language the app speaks. */
export const VOICE_SAMPLES: Record<SpokenLanguage, { label: string; text: string }> = {
  en: { label: 'Play in English', text: 'Hello. This is the voice that answers you out loud in a live conversation.' },
  es: { label: 'Play in Spanish', text: 'Hola. Esta es la voz que te responde cuando hablamos en vivo.' },
}

const VOICE_LANGUAGES = { en: 'English', es: 'Spanish' } as const
const shotVoices = [
  { voiceURI: 'samantha', name: 'Samantha', lang: 'en-US', localService: true },
  { voiceURI: 'paulina', name: 'Paulina', lang: 'es-MX', localService: true },
]

/** Settings preview for the voices used in conversation. */
export function VoiceSample({ shot }: { shot?: VoiceTestShot }) {
  const [voices, setVoices] = useState<Pick<SpeechSynthesisVoice, 'voiceURI' | 'name' | 'lang' | 'localService'>[]>(shot ? shotVoices : [])
  const [choices, setChoices] = useState(() => ({ en: savedVoice('en'), es: savedVoice('es') }))
  const [playing, setPlaying] = useState<SpokenLanguage>()
  const [voice, setVoice] = useState('')
  const [error, setError] = useState('')
  const hush = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    const synthesis = !shot && canSpeak() ? window.speechSynthesis : undefined
    const refresh = () => {
      try { setVoices(synthesis?.getVoices?.().filter(voice => voice.localService) ?? []) } catch { /* The system may still be starting. */ }
    }
    if (synthesis) refresh()
    synthesis?.addEventListener?.('voiceschanged', refresh)
    return () => { synthesis?.removeEventListener?.('voiceschanged', refresh); hush.current?.() }
  }, [shot])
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
    {!shot && !canSpeak() ? <p>This computer has no voice to speak with, so answers in a live conversation stay in text.</p> : <>
      <p>In a live conversation the answers are said out loud with this computer&apos;s own voice. Play a sentence to hear it.</p>
      {(Object.keys(VOICE_LANGUAGES) as SpokenLanguage[]).map(language => {
        const label = VOICE_LANGUAGES[language]
        const options = voices.filter(voice => voiceMatches(language, voice.lang))
        const choice = shot ? options[0]?.voiceURI : choices[language]
        const missing = Boolean(choice && choice !== 'automatic' && !options.some(voice => voice.voiceURI === choice))
        return <SettingRow key={language} label={`${label} voice`} help={missing
          ? <span role="status">The selected voice is unavailable. Using the system default voice.</span> : null}>
          <div className="voice-test-row">
            <SettingSelect label={`${label} voice`} value={missing ? '' : choice ?? 'automatic'}
              options={[{ value: 'automatic', label: 'Automatic' }, { value: '', label: 'System default' },
                ...options.map(voice => ({ value: voice.voiceURI, label: `${voice.name} (${voice.lang})` }))]}
              onChange={value => { stop(); setVoice(''); setError(''); setSavedVoice(language, value); setChoices({ ...choices, [language]: value }) }} />
            <button type="button" className="ghost" aria-pressed={playing === language} onClick={() => playing === language ? stop() : play(language)}>
              <Volume2 size={16} aria-hidden="true" />{playing === language ? 'Stop' : VOICE_SAMPLES[language].label}
            </button>
          </div>
        </SettingRow>
      })}
      {voice !== '' && !error && <p className="hint" role="status">{voice === 'the system picks' ? 'The system chose the voice.' : `Voice: ${voice}.`}</p>}
      {voiceMuted() && <p className="hint">In live conversations the voice is off now, so answers come in text. Press Mute on Home or Voice off in the project panel to hear Sparky again.</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section>
}
