// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canSpeak, speak, voiceFor } from '../src/renderer/src/chat/speak'

// The computer's voice, as the window drives it: what it was given to say, and the test ends each piece itself.
let said
let cancelled
beforeEach(() => {
  vi.useFakeTimers()
  said = []; cancelled = 0
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  window.speechSynthesis = { speak: piece => { said.push(piece) }, cancel: () => { cancelled += 1 } }
})
afterEach(() => { vi.useRealTimers(); delete window.speechSynthesis; delete globalThis.SpeechSynthesisUtterance })

it('says an answer piece by piece and tells the end once', () => {
  expect(canSpeak()).toBe(true)
  const ended = vi.fn()
  speak(`${'A first sentence that is long enough to stand alone as a piece of its own, said by itself. '.repeat(5)}Then the end.`, ended)
  expect(said).toHaveLength(1)
  said[0].onend()
  expect(said.length).toBeGreaterThan(1)
  // An old piece saying it ended again does not skip the one being said.
  const now = said.length
  said[0].onend()
  expect(said).toHaveLength(now)
  while (!ended.mock.calls.length) said.at(-1).onend()
  expect(ended).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not wait for a voice that never says a piece ended', () => {
  const ended = vi.fn()
  speak('One short sentence.', ended)
  vi.advanceTimersByTime(60_000)
  // Left behind: what it may still be saying is cut, and the end is told once.
  expect(cancelled).toBe(1)
  expect(ended).toHaveBeenCalledOnce()
  // The cut piece ending or failing late changes nothing.
  said[0].onend(); said[0].onerror()
  expect(ended).toHaveBeenCalledOnce()
  expect(said).toHaveLength(1)
})

it('stops at once when asked, without telling an end, and ends on a failure', () => {
  const ended = vi.fn()
  const stop = speak('One. Two.', ended)
  stop()
  expect(cancelled).toBe(1)
  expect(vi.getTimerCount()).toBe(0)
  said[0].onend(); said[0].onerror()
  vi.advanceTimersByTime(60_000)
  expect(ended).not.toHaveBeenCalled()
  // Stopping twice does nothing more.
  stop()
  expect(cancelled).toBe(1)

  const failed = vi.fn()
  speak('It fails.', failed)
  said.at(-1).onerror()
  expect(failed).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('has nothing to say with where there is no voice', () => {
  delete window.speechSynthesis
  expect(canSpeak()).toBe(false)
  const ended = vi.fn()
  speak('Hello.', ended)
  expect(ended).toHaveBeenCalledOnce()
})

const VOICES = [
  { name: 'Samantha', lang: 'en-US', default: true, localService: true },
  { name: 'Daniel', lang: 'en-GB', localService: true },
  { name: 'Online Spanish', lang: 'es-US', localService: false },
  { name: 'Monica', lang: 'es-ES', localService: true },
  { name: 'Paulina', lang: 'es-MX', localService: true },
]

it('chooses a voice of the answer\'s language, of the person\'s own region when there is one', () => {
  expect(voiceFor('en', VOICES, 'en-US').name).toBe('Samantha')
  expect(voiceFor('en', VOICES, 'en-GB').name).toBe('Daniel')
  // A Spanish answer on a computer set to English: no region to match, no default among them, so one that works offline.
  expect(voiceFor('es', VOICES, 'en-US').name).toBe('Monica')
  expect(voiceFor('es', VOICES, 'es-MX').name).toBe('Paulina')
  expect(voiceFor('es', VOICES, 'es_MX').name).toBe('Paulina')
  // No voice of that language on this computer: the system picks by the tag.
  expect(voiceFor('es', VOICES.slice(0, 2), 'es-MX')).toBeUndefined()
  expect(voiceFor('en', [], 'en-US')).toBeUndefined()
})

it('says a Spanish answer in a Spanish voice and an English one in an English voice, and tells how it went', () => {
  window.speechSynthesis.getVoices = () => VOICES
  const steps = []
  const step = (name, detail) => steps.push([name, detail])
  const ended = vi.fn()
  speak('Hola Julio, el proyecto tiene dos tareas en revision y una que se puede empezar ahora.', ended, step)
  expect([said[0].voice.name, said[0].lang]).toEqual(['Monica', 'es-ES'])
  // It started, and says so once however often the voice repeats it.
  said[0].onstart(); said[0].onstart()
  expect(steps.map(each => each[0])).toEqual(['speak-start'])
  expect(steps[0][1]).toMatchObject({ language: 'es', voice: 'Monica' })
  said[0].onend()
  expect(steps.map(each => each[0])).toEqual(['speak-start', 'speak-end'])
  expect(steps[1][1]).toMatchObject({ pieces: 1 })
  expect(ended).toHaveBeenCalledOnce()

  said = []
  speak('Julio, did you mean the sidebar?', () => {}, step)
  expect([said[0].voice.name, said[0].lang]).toEqual(['Samantha', 'en-US'])
})

it('tells why the voice failed, and when it was left behind without ever starting', () => {
  // No voices yet, as in a window that has just opened: the tag alone says the language.
  const steps = []
  const ended = vi.fn()
  speak('Hola, el proyecto tiene dos tareas.', ended, (name, detail) => steps.push([name, detail]))
  expect(said[0].voice).toBeUndefined()
  expect(said[0].lang).toBe('es-ES')
  said[0].onerror({ error: 'not-allowed' })
  expect(steps).toEqual([['speak-error', { code: 'not-allowed', piece: 1, pieces: 1 }]])
  expect(ended).toHaveBeenCalledOnce()
  // A late end of the piece that failed tells nothing more.
  said[0].onend()
  expect(steps).toHaveLength(1)

  said = []
  const later = []
  speak('One short sentence.', () => {}, (name, detail) => later.push([name, detail]))
  vi.advanceTimersByTime(60_000)
  expect(later).toEqual([['speak-left-behind', { piece: 1, pieces: 1, started: false }]])
})

