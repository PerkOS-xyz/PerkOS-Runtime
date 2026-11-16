// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { spokenLanguage } from '../src/shared/live-talk'

// The dictation and the voice themselves have their own tests. Here they are stood in for, to look at what the two
// sections of Settings show for each thing those can say.
const mic = vi.hoisted(() => ({ value: undefined, heard: undefined }))
vi.mock('../src/renderer/src/chat/useDictation', () => ({
  useDictation: onHeard => { mic.heard = onHeard; return mic.value },
  useMeter: () => ({ level: 0.4, seconds: 1.2 }),
}))
const voice = vi.hoisted(() => ({ can: true, calls: [], stops: 0 }))
vi.mock('../src/renderer/src/chat/speak', () => ({
  canSpeak: () => voice.can,
  speak: (text, onEnd, onStep) => { voice.calls.push({ text, onEnd, onStep }); return () => { voice.stops += 1 } },
}))
const { MicrophoneTest, VoiceSample, VOICE_SAMPLES } = await import('../src/renderer/src/settings/VoiceTests')

let container
let root
const show = async element => { await act(async () => { root.render(element) }) }
const button = name => [...container.querySelectorAll('button')].find(each => each.textContent === name)
const text = () => container.textContent
const alert = () => container.querySelector('[role="alert"]')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mic.value = { supported: true, state: '', error: '', meter: {}, toggle: vi.fn() }
  voice.can = true; voice.calls.length = 0; voice.stops = 0
  window.localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals() })

it('records a test sentence with the microphone and shows what the app understood', async () => {
  await show(<MicrophoneTest />)
  expect(container.querySelector('h3').textContent).toBe('Test the microphone')
  await act(async () => { button('Start the test').click() })
  expect(mic.value.toggle).toHaveBeenCalledTimes(1)
  // Recording: the same button stops it, and the level and the time show.
  mic.value = { ...mic.value, state: 'Recording' }
  await show(<MicrophoneTest />)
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
  expect(text()).toContain('Nothing was heard. Check which microphone the system uses for input, and try again.')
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
  await act(async () => { button('Play in English').click() })
  expect(voice.calls).toHaveLength(1)
  expect(voice.calls[0].text).toBe(VOICE_SAMPLES.en.text)
  expect(button('Play in English')).toBeUndefined()
  expect(button('Stop').getAttribute('aria-pressed')).toBe('true')
  await act(async () => { voice.calls[0].onStep('speak-start', { language: 'en', voice: 'Samantha', waitedMs: 30 }) })
  expect(text()).toContain('Voice: Samantha.')
  // The other one asked for meanwhile: the first is cut, never said over.
  await act(async () => { button('Play in Spanish').click() })
  expect(voice.stops).toBe(1)
  expect(voice.calls[1].text).toBe(VOICE_SAMPLES.es.text)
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
  expect(text()).toContain('In live conversations the voice is off now, so answers come in text. The Voice off button there turns it on.')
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
