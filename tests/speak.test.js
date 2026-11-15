// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canSpeak, speak } from '../src/renderer/src/chat/speak'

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
