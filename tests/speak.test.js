// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setSavedVoice } from '../src/renderer/src/chat/voice-settings'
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
afterEach(() => { window.localStorage.clear(); vi.useRealTimers(); delete window.speechSynthesis; delete globalThis.SpeechSynthesisUtterance })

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

it('uses the saved local voice for each language and falls back to the system default if removed', () => {
  const defaultVoice = { voiceURI: 'default-en', name: 'Samantha', lang: 'en-US', default: true, localService: true }
  const english = { voiceURI: 'en', name: 'Daniel', lang: 'en-GB', localService: true }
  const spanish = { voiceURI: 'es', name: 'Paulina', lang: 'es-MX', localService: true }
  window.speechSynthesis.getVoices = () => [defaultVoice, english, spanish]
  setSavedVoice('en', 'en')
  setSavedVoice('es', 'es')
  speak('Here is your update.', vi.fn())()
  speak('Hola. Aquí está tu actualización.', vi.fn(), undefined, 'es')()
  expect(said.map(piece => piece.voice)).toEqual([english, spanish])
  window.speechSynthesis.getVoices = () => [defaultVoice]
  speak('Another update.', vi.fn(), undefined, 'en')()
  expect(said.at(-1).voice).toBe(defaultVoice)
  speak('Hola.', vi.fn(), undefined, 'es')()
  expect(said.at(-1).voice).toBeUndefined()
  expect(said.at(-1).lang).toBe('es-MX')
})

// The voices of a Mac, in the order it lists them: the default first, then by name, the novelty and robotic ones among them.
const accent = String.fromCharCode(0x301)
const VOICES = [
  { name: 'Samantha', lang: 'en-US', default: true, localService: true },
  { name: 'Albert', lang: 'en-US', localService: true },
  { name: 'Daniel', lang: 'en-GB', localService: true },
  { name: 'Eddy (Spanish (Spain))', lang: 'es-ES', localService: true },
  { name: 'Eddy (Spanish (Mexico))', lang: 'es-MX', localService: true },
  { name: `Mo${accent}nica`, lang: 'es-ES', localService: true },
  { name: 'Paulina', lang: 'es-MX', localService: true },
]
const named = voice => voice?.name.normalize('NFD').replace(accent, '')

it('chooses the voice the person set when it speaks the language, else a natural one, never the first by chance', () => {
  expect(named(voiceFor('en', VOICES, 'en-US'))).toBe('Samantha')
  // The default stays the default on a computer of another region: the person chose it.
  expect(named(voiceFor('en', VOICES, 'en-GB'))).toBe('Samantha')
  // And it is the default even when a voice better known by name is there too.
  expect(named(voiceFor('en', [{ name: 'Samantha', lang: 'en-US', localService: true }, { name: 'Karen', lang: 'en-AU', default: true, localService: true }], 'en-US'))).toBe('Karen')
  // A Spanish answer on a computer set to English: no default among them, so a natural voice, of the Americas
  // unless the computer is set to Spain. Not the robotic one the list happens to start with.
  expect(named(voiceFor('es', VOICES, 'en-US'))).toBe('Paulina')
  expect(named(voiceFor('es', VOICES, 'es-MX'))).toBe('Paulina')
  expect(named(voiceFor('es', VOICES, 'es-ES'))).toBe('Monica')
  expect(named(voiceFor('es', VOICES, 'es_ES'))).toBe('Monica')
  // An English answer on a computer whose default voice is Spanish: a natural English voice, not the novelty one.
  const spanishMac = [{ name: 'Paulina', lang: 'es-MX', default: true, localService: true }, { name: 'Albert', lang: 'en-US', localService: true }, { name: 'Daniel (Enhanced)', lang: 'en-GB', localService: true }]
  expect(named(voiceFor('en', spanishMac, 'es-MX'))).toBe('Daniel (Enhanced)')
  expect(named(voiceFor('es', spanishMac, 'es-MX'))).toBe('Paulina')
  // None known by name: one of the region, else one that works without the network, else the first.
  const other = [{ name: 'Online', lang: 'es-US', localService: false }, { name: 'Helena', lang: 'es-ES', localService: true }, { name: 'Sabina', lang: 'es-MX', localService: true }]
  expect(named(voiceFor('es', other, 'es-MX'))).toBe('Sabina')
  expect(named(voiceFor('es', other, 'en-US'))).toBe('Helena')
  expect(named(voiceFor('es', other.slice(0, 1), 'en-US'))).toBe('Online')
  // No voice of that language on this computer: the system picks by the tag.
  expect(voiceFor('es', VOICES.slice(0, 3), 'es-MX')).toBeUndefined()
  expect(voiceFor('en', [], 'en-US')).toBeUndefined()
})

it('says a Spanish answer in a Spanish voice and an English one in an English voice, and tells how it went', () => {
  window.speechSynthesis.getVoices = () => VOICES
  const steps = []
  const step = (name, detail) => steps.push([name, detail])
  const ended = vi.fn()
  speak('Hola Julio, el proyecto tiene dos tareas en revision y una que se puede empezar ahora.', ended, step)
  expect([said[0].voice.name, said[0].lang]).toEqual(['Paulina', 'es-MX'])
  // It started, and says so once however often the voice repeats it.
  said[0].onstart(); said[0].onstart()
  expect(steps.map(each => each[0])).toEqual(['speak-start'])
  expect(steps[0][1]).toMatchObject({ language: 'es', voice: 'Paulina' })
  said[0].onend()
  expect(steps.map(each => each[0])).toEqual(['speak-start', 'speak-end'])
  expect(steps[1][1]).toMatchObject({ pieces: 1 })
  expect(ended).toHaveBeenCalledOnce()

  // An answer too short to tell is said in the language of the one before it.
  said = []
  speak('OK.', () => {}, step)
  expect(said[0].voice.name).toBe('Paulina')
  said = []
  speak('Julio, did you mean the sidebar?', () => {}, step)
  expect([said[0].voice.name, said[0].lang]).toEqual(['Samantha', 'en-US'])
  said = []
  speak('OK.', () => {}, step)
  expect(said[0].voice.name).toBe('Samantha')

  // A sample is said in the language it is given, and the talk does not follow it: the next short answer is still English.
  said = []
  speak('OK.', () => {}, step, 'es')
  expect([said[0].voice.name, said[0].lang]).toEqual(['Paulina', 'es-MX'])
  said = []
  speak('OK.', () => {}, step)
  expect(said[0].voice.name).toBe('Samantha')
})

it('tells the end once, after the last piece, and nothing at all for a saying that was stopped', () => {
  const steps = []
  const step = (name, detail) => steps.push([name, detail])
  const ended = vi.fn()
  speak(`${'A first sentence that is long enough to stand alone as a piece of its own, said by itself. '.repeat(5)}Then the end.`, ended, step)
  said[0].onstart()
  said[0].onend()
  // More pieces follow: it has not ended, and the pieces after the first do not start it again.
  expect(said.length).toBeGreaterThan(1)
  said[1].onstart()
  expect(steps.map(each => each[0])).toEqual(['speak-start'])
  while (!ended.mock.calls.length) said.at(-1).onend()
  expect(steps.map(each => each[0])).toEqual(['speak-start', 'speak-end'])
  expect(steps[1][1].pieces).toBe(said.length)

  // Stopped (he was muted, or written to): the voice reports an error for the piece it cut, and that is not news.
  said = []
  const later = []
  const stop = speak('One short sentence.', () => {}, (name, detail) => later.push([name, detail]))
  stop()
  said[0].onstart(); said[0].onerror({ error: 'interrupted' }); said[0].onend()
  vi.advanceTimersByTime(60_000)
  expect(later).toEqual([])
})

it('tells why the voice failed, when it was left behind without ever starting, and goes on when telling fails', () => {
  // No voices yet, as in a window that has just opened: the tag alone says the language.
  const steps = []
  const ended = vi.fn()
  speak('Hola, el proyecto tiene dos tareas.', ended, (name, detail) => steps.push([name, detail]))
  expect(said[0].voice).toBeUndefined()
  expect(said[0].lang).toBe('es-MX')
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

  // A journal that throws does not hold the conversation: the saying still ends.
  said = []
  const over = vi.fn()
  speak('One short sentence.', over, () => { throw new Error('The journal is full.') })
  said[0].onstart()
  said[0].onend()
  expect(over).toHaveBeenCalledOnce()
})
