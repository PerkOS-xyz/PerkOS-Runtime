// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { watchDecorativeMotion } from '../src/renderer/src/decorative-motion'

let focused: boolean
let hidden: boolean
let stop: () => void
const paused = () => document.documentElement.classList.contains('decorative-motion-paused')
const idleMs = 120_000

beforeEach(() => {
  vi.useFakeTimers()
  focused = true
  hidden = false
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  stop = watchDecorativeMotion(window)
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('pauses at two minutes after the latest input and resumes on input', () => {
  expect(paused()).toBe(false)
  vi.advanceTimersByTime(idleMs - 1)
  window.dispatchEvent(new Event('pointermove'))
  vi.advanceTimersByTime(idleMs - 1)
  expect(paused()).toBe(false)
  vi.advanceTimersByTime(1)
  expect(paused()).toBe(true)
  window.dispatchEvent(new Event('keydown'))
  expect(paused()).toBe(false)
})

it('requires both focus and visibility to resume', () => {
  focused = false
  window.dispatchEvent(new Event('blur'))
  expect(paused()).toBe(true)

  hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  focused = true
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('pointerdown'))
  expect(paused()).toBe(true)

  hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(paused()).toBe(false)

  hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  expect(paused()).toBe(true)
  hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(paused()).toBe(false)

  vi.advanceTimersByTime(idleMs)
  expect(paused()).toBe(true)
})
