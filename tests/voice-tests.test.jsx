// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { spokenLanguage } from '../src/shared/live-talk'

// The dictation and the voice themselves have their own tests. Here they are stood in for, to look at what the two
// sections of Settings show for each thing those can say.
const mic = vi.hoisted(() => ({ value: undefined, heard: undefined, level: 0, watching: new Set() }))
vi.mock('../src/renderer/src/chat/useDictation', () => ({
  useDictation: onHeard => { mic.heard = onHeard; return mic.value },
  useMeter: () => ({ level: 0.4, seconds: 1.2 }),
}))
const voice = vi.hoisted(() => ({ can: true, calls: [], stops: 0 }))
vi.mock('../src/renderer/src/chat/speak', () => ({
  canSpeak: () => voice.can,
  speak: (text, onEnd, onStep, as) => { voice.calls.push({ text, onEnd, onStep, as }); return () => { voice.stops += 1 } },
}))
const { MicrophoneTest, VoiceSample, VOICE_SAMPLES, SILENCE_SECONDS } = await import('../src/renderer/src/settings/VoiceTests')

let container
let root
const show = async element => { await act(async () => { root.render(element) }) }
const button = name => [...container.querySelectorAll('button')].find(each => each.textContent === name)
const text = () => container.textContent
const alert = () => container.querySelector('[role="alert"]')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mic.level = 0; mic.watching.clear()
  mic.value = { supported: true, state: '', error: '', meter: { get: () => ({ level: mic.level, seconds: 0 }), subscribe: listener => { mic.watching.add(listener); return () => mic.watching.delete(listener) } }, toggle: vi.fn() }
  voice.can = true; voice.calls.length = 0; voice.stops = 0
  window.localStorage.clear()
  window.runtimeSpeech = { microphonePermission: vi.fn(async () => 'granted') }
  vi.stubGlobal('speechSynthesis', new EventTarget())
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals() })

it('records a test sentence with the microphone and shows what the app understood', async () => {
  await show(<MicrophoneTest />)
  expect(container.querySelector('h3').textContent).toBe('Test the microphone')
  await act(async () => { button('Start the test').click() })
  expect(mic.value.toggle).toHaveBeenCalledTimes(1)
  // Recording: the same button stops it, and the level and the time show.
  mic.value = { ...mic.value, state: 'Recording', microphone: 'USB Microphone' }
  await show(<MicrophoneTest />)
  expect(text()).toContain('Listening on USB Microphone')
  expect(button('Stop and read').getAttribute('aria-pressed')).toBe('true')
  expect(button('Stop and read').disabled).toBe(false)
  expect(container.querySelector('meter').value).toBe(0.4)
  expect(text()).toContain('1.2 s')
  // Being read: nothing to press, and it says what it is doing.
  mic.value = { ...mic.value, state: 'Transcribing' }
  await show(<MicrophoneTest />)
  expect(button('Start the test').disabled).toBe(true)
  expect(container.querySelector('[role="status"]').textContent).toBe('Transcribing')
  mic.value = { ...mic.value, state: '' }
  await act(async () => { mic.heard('Open the board of the bakery project.') })
  await show(<MicrophoneTest />)
  expect(text()).toContain('The app understood: Open the board of the bakery project.')
  // A new test starts clean: the sentence from before is not left as if it were this one.
  await act(async () => { button('Start the test').click() })
  expect(text()).not.toContain('The app understood')
})

it('says when nothing was heard, shows why a test could not run, and a download as it goes', async () => {
  await show(<MicrophoneTest />)
  await act(async () => { mic.heard('') })
  expect(text()).toContain('Nothing was heard. Used System default microphone. Microphone access is allowed.')
  mic.value = { ...mic.value, state: 'Downloading the voice model, 12% of 671 MB' }
  await show(<MicrophoneTest />)
  expect(container.querySelector('[role="status"]').textContent).toBe('Downloading the voice model, 12% of 671 MB')
  expect(text()).not.toContain('Nothing was heard')
  mic.value = { ...mic.value, state: '', error: 'Microphone access was denied.' }
  await show(<MicrophoneTest />)
  expect(alert().textContent).toBe('Microphone access was denied.')
  // What failed is not also told as silence.
  expect(text()).not.toContain('Nothing was heard')
})

it('names the microphone and explains how to restore denied permission', async () => {
  window.runtimeSpeech.microphonePermission.mockResolvedValue('denied')
  mic.value.microphone = 'USB Microphone'
  await show(<MicrophoneTest />)
  await act(async () => { mic.heard('') })
  expect(text()).toContain('Nothing was heard. Used USB Microphone. Microphone access is denied.')
  expect(text()).toContain('Allow microphone access for PerkOS in your system privacy settings')
  mic.value = { ...mic.value, microphoneDenied: true, error: 'Denied' }
  await show(<MicrophoneTest />)
  expect(alert().textContent).toContain('Could not open System default microphone. Microphone access is denied.')
})

it('lists the system microphone first, restores a selection, and reports a disconnected microphone', async () => {
  const media = new EventTarget()
  const input = (deviceId, label) => ({ kind: 'audioinput', deviceId, label })
  media.enumerateDevices = vi.fn(async () => [
    input('default', 'Default - Built-in Microphone'), input('built-in', 'Built-in Microphone'), input('usb', 'USB Microphone'),
  ])
  vi.stubGlobal('navigator', { mediaDevices: media })
  await show(<MicrophoneTest />)
  const select = () => container.querySelector('[aria-label="Microphone"]')
  await act(async () => { select().click() })
  const options = [...container.querySelectorAll('[role="option"]')]
  expect(options.map(option => option.textContent)).toEqual(['System default microphone', 'Built-in Microphone', 'USB Microphone'])
  await act(async () => { options[2].click() })
  await show(null)
  await show(<MicrophoneTest />)
  expect(select().textContent).toBe('USB Microphone')
  media.enumerateDevices.mockResolvedValue([input('built-in', 'Built-in Microphone')])
  await act(async () => { media.dispatchEvent(new Event('devicechange')) })
  expect(select().textContent).toBe('System default microphone')
  expect(text()).toContain('The selected microphone is unavailable.')
})

it('saves local voices independently by language and reports a removed voice', async () => {
  const samantha = { voiceURI: 'samantha', name: 'Samantha', lang: 'en-US', localService: true }
  const paulina = { voiceURI: 'paulina', name: 'Paulina', lang: 'es-MX', localService: true }
  const online = { voiceURI: 'online', name: 'Online', lang: 'en-US', localService: false }
  window.speechSynthesis.getVoices = vi.fn(() => [samantha, paulina, online])
  await show(<VoiceSample />)
  const select = language => container.querySelector(`[aria-label="${language} voice"]`)
  for (const [language, name] of [['English', 'Samantha (en-US)'], ['Spanish', 'Paulina (es-MX)']]) {
    await act(async () => { select(language).click() })
    expect([...container.querySelectorAll('[role="option"]')].map(option => option.textContent))
      .toEqual(['Automatic', 'System default', name])
    await act(async () => { button(name).click() })
  }
  await show(null)
  await show(<VoiceSample />)
  expect(select('English').textContent).toBe('Samantha (en-US)')
  expect(select('Spanish').textContent).toBe('Paulina (es-MX)')
  window.speechSynthesis.getVoices.mockReturnValue([paulina])
  await act(async () => { window.speechSynthesis.dispatchEvent(new Event('voiceschanged')) })
  expect(select('English').textContent).toBe('System default')
  expect(select('Spanish').textContent).toBe('Paulina (es-MX)')
  expect(text()).toContain('The selected voice is unavailable. Using the system default voice.')
})

it('stops a test by itself when the microphone picks up no sound at all, and leaves one with sound to its pause', async () => {
  vi.useFakeTimers()
  try {
    /** A frame of the microphone at this level. */
    const frame = level => { mic.level = level; for (const listener of mic.watching) listener() }
    mic.value = { ...mic.value, state: 'Recording' }
    await show(<MicrophoneTest />)
    expect(text()).toContain(`With no sound in the first ${SILENCE_SECONDS} seconds the test stops.`)
    // A room that is only quiet, or a microphone that is off: frames arrive and none is a sound.
    act(() => { frame(0); frame(0.01) })
    await act(async () => { await vi.advanceTimersByTimeAsync(SILENCE_SECONDS * 1000 - 100) })
    expect(mic.value.toggle).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(mic.value.toggle).toHaveBeenCalledTimes(1)
    // Stopped and read: nothing waits any more.
    mic.value = { ...mic.value, state: '', toggle: vi.fn() }
    await show(<MicrophoneTest />)
    await act(async () => { await vi.advanceTimersByTimeAsync(SILENCE_SECONDS * 2000) })
    expect(mic.value.toggle).not.toHaveBeenCalled()
    // Someone speaks: the recording is left to end at their pause, however long they take.
    mic.value = { ...mic.value, state: 'Recording' }
    await show(<MicrophoneTest />)
    act(() => { frame(0.4); frame(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(SILENCE_SECONDS * 3000) })
    expect(mic.value.toggle).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it('shows no microphone test where the window cannot hear', async () => {
  mic.value = { ...mic.value, supported: false }
  await show(<MicrophoneTest />)
  expect(container.innerHTML).toBe('')
})

it('plays a sentence in each language the app speaks, names the voice that said it, and stops', async () => {
  // Each sample is told as its own language by the same rule that picks the voice of an answer.
  expect(spokenLanguage(VOICE_SAMPLES.en.text, 'es')).toBe('en')
  expect(spokenLanguage(VOICE_SAMPLES.es.text, 'en')).toBe('es')
  await show(<VoiceSample />)
  expect(container.querySelector('h3').textContent).toBe('Hear the voice')
  // Live conversations have the voice on: nothing is said about it being off.
  expect(text()).not.toContain('the voice is off')
  await act(async () => { button('Play in English').click() })
  expect(voice.calls).toHaveLength(1)
  expect(voice.calls[0].text).toBe(VOICE_SAMPLES.en.text)
  // Said as a sample of that language, so that a talk does not take its language from it.
  expect(voice.calls[0].as).toBe('en')
  expect(button('Play in English')).toBeUndefined()
  expect(button('Stop').getAttribute('aria-pressed')).toBe('true')
  await act(async () => { voice.calls[0].onStep('speak-start', { language: 'en', voice: 'Samantha', waitedMs: 30 }) })
  expect(text()).toContain('Voice: Samantha.')
  // The other one asked for meanwhile: the first is cut, never said over.
  await act(async () => { button('Play in Spanish').click() })
  expect(voice.stops).toBe(1)
  expect(voice.calls[1].text).toBe(VOICE_SAMPLES.es.text)
  expect(voice.calls[1].as).toBe('es')
  expect(text()).not.toContain('Samantha')
  await act(async () => { voice.calls[1].onStep('speak-start', { language: 'es', voice: 'the system picks', waitedMs: 30 }) })
  expect(text()).toContain('The system chose the voice.')
  await act(async () => { button('Stop').click() })
  expect(voice.stops).toBe(2)
  expect(button('Play in Spanish')).toBeDefined()
  // Said to the end: the button is itself again.
  await act(async () => { button('Play in English').click() })
  await act(async () => { voice.calls[2].onEnd() })
  expect(button('Stop')).toBeUndefined()
  expect(button('Play in English')).toBeDefined()
})

it('says when the voice failed, stops it on leaving, and tells that live conversations have it off', async () => {
  window.localStorage.setItem('perkos.live-talk.muted', '1')
  await show(<VoiceSample />)
  expect(text()).toContain('In live conversations the voice is off now, so answers come in text. Press Mute on Home or Voice off in the project panel to hear Sparky again.')
  await act(async () => { button('Play in English').click() })
  await act(async () => { voice.calls[0].onStep('speak-error', { code: 'synthesis-failed', piece: 1, pieces: 1 }); voice.calls[0].onEnd() })
  expect(alert().textContent).toBe('The voice could not play (synthesis-failed).')
  expect(button('Play in English')).toBeDefined()
  await act(async () => { button('Play in Spanish').click() })
  expect(alert()).toBeNull()
  const before = voice.stops
  act(() => root.unmount()); root = createRoot(container)
  expect(voice.stops).toBe(before + 1)
})

it('says so where this computer has no voice, and offers nothing to play', async () => {
  voice.can = false
  await show(<VoiceSample />)
  expect(text()).toContain('This computer has no voice to speak with, so answers in a live conversation stay in text.')
  expect(container.querySelectorAll('button')).toHaveLength(0)
})
