// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Toasts } from '../src/renderer/src/Toasts'

import { writeToastPref } from '../src/renderer/src/toast-pref'

const milestone = {
  type: 'task/milestone', milestone: 'merged', projectId: 'other', taskId: 'task',
  code: 'P-1', name: 'Write the rules', at: 100,
}
let host, root, receive, onOpen, onOpenWaiting
const tick = ms => act(() => vi.advanceTimersByTime(ms))
const send = (event = milestone) => act(() => receive?.(event))
const notice = () => host.querySelector('.toast')
const countdown = () => notice().querySelector('.toast-countdown-bar')
const pointer = type => act(() => notice().dispatchEvent(new MouseEvent(type, { bubbles: true })))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { onEvent: listener => { receive = listener; return () => { receive = undefined } } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  onOpen = vi.fn()
  onOpenWaiting = vi.fn()
  act(() => root.render(<Toasts onScreen="current" onOpen={onOpen} onOpenWaiting={onOpenWaiting} />))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  writeToastPref(true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('announces the title and body, then fades after five seconds', () => {
  send({ type: 'node/event', nodeId: 'linked', event: milestone })
  expect(host.querySelector('[role="status"][aria-label="Notices"][aria-live="polite"]').textContent)
    .toBe('P-1 mergedWrite the rules')
  expect(countdown().style.animationDuration).toBe('5000ms')
  expect(countdown().style.getPropertyValue('--toast-countdown-width')).toBe('100%')
  tick(4999)
  expect(notice().dataset.leaving).toBe('false')
  tick(1)
  expect(notice().dataset.leaving).toBe('true')
  tick(300)
  expect(notice()).toBeNull()
})

it('preserves the remaining time while either pointer or keyboard focus is inside', () => {
  send()
  tick(2000)
  pointer('pointerover')
  expect(countdown().style.animationPlayState).toBe('paused')
  expect(countdown().style.animationDuration).toBe('5000ms')
  pointer('pointerout')
  expect(countdown().style.animationPlayState).toBe('running')
  expect(countdown().style.animationDuration).toBe('3000ms')
  expect(countdown().style.getPropertyValue('--toast-countdown-width')).toBe('60%')
  pointer('pointerover')
  tick(6000)
  expect(notice().dataset.leaving).toBe('false')
  const button = notice().querySelector('button')
  act(() => button.focus())
  pointer('pointerout')
  expect(countdown().style.animationPlayState).toBe('paused')
  tick(6000)
  expect(notice().dataset.leaving).toBe('false')
  act(() => button.blur())
  expect(countdown().style.animationPlayState).toBe('running')
  tick(2999)
  expect(notice().dataset.leaving).toBe('false')
  tick(1)
  expect(notice().dataset.leaving).toBe('true')
})

it('opens and removes a pressed notice', () => {
  send()
  act(() => notice().querySelector('button').click())
  expect(onOpen).toHaveBeenCalledWith('other', 'task')
  tick(300)
  expect(notice()).toBeNull()
})

it('restarts the bar and timer when a notice is replaced', () => {
  send()
  const previousBar = countdown()
  tick(2000)
  send({ ...milestone, milestone: 'done', at: 200 })
  expect(host.querySelectorAll('.toast')).toHaveLength(1)
  expect(notice().querySelector('strong').textContent).toBe('P-1 is done')
  expect(countdown()).not.toBe(previousBar)
  expect(countdown().style.animationDuration).toBe('5000ms')
  tick(4999)
  expect(notice().dataset.leaving).toBe('false')
  tick(1)
  expect(notice().dataset.leaving).toBe('true')
})

it('closes a needs-you notice after fifteen seconds of unpaused time', () => {
  send({ ...milestone, milestone: 'question' })
  expect(countdown().style.animationDuration).toBe('15000ms')
  tick(5000)
  pointer('pointerover')
  tick(15000)
  expect(countdown().style.animationPlayState).toBe('paused')
  expect(notice().dataset.leaving).toBe('false')
  pointer('pointerout')
  expect(countdown().style.animationDuration).toBe('10000ms')
  tick(9999)
  expect(notice().dataset.leaving).toBe('false')
  tick(1)
  expect(notice().dataset.leaving).toBe('true')
  tick(300)
  expect(notice()).toBeNull()
})

it('keeps a failed notice until dismissed', () => {
  send({ ...milestone, milestone: 'failed' })
  expect(countdown()).toBeNull()
  tick(10000)
  expect(notice().dataset.sticky).toBe('true')
  act(() => notice().querySelector('[aria-label="Dismiss notice"]').click())
  tick(300)
  expect(notice()).toBeNull()
  expect(onOpen).not.toHaveBeenCalled()
})

it('evicts the oldest notices and opens waiting work from the overflow button', () => {
  send({ ...milestone, milestone: 'failed' })
  for (const index of [2, 3, 4, 5]) {
    send({ ...milestone, taskId: `task-${index}`, code: `P-${index}` })
  }
  expect([...host.querySelectorAll('.toast strong')].map(title => title.textContent))
    .toEqual(['P-3 merged', 'P-4 merged', 'P-5 merged'])
  const overflow = host.querySelector('.toast-overflow')
  expect(overflow.textContent).toBe('2 more waiting')
  act(() => overflow.click())
  expect(onOpenWaiting).toHaveBeenCalledOnce()
  expect(host.querySelector('.toast-overflow')).toBeNull()
})

it('dismisses only the focused notice on Escape', () => {
  send()
  send({ ...milestone, taskId: 'second', code: 'P-2' })
  const second = host.querySelectorAll('.toast')[1]
  const button = second.querySelector('button')
  act(() => button.focus())
  act(() => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(second.dataset.leaving).toBe('true')
  expect(notice().dataset.leaving).toBe('false')
  tick(300)
  expect(host.querySelectorAll('.toast')).toHaveLength(1)
  expect(onOpen).not.toHaveBeenCalled()
})

it('omits the countdown and closes without a fade under reduced motion', () => {
  vi.stubGlobal('matchMedia', vi.fn(query => ({ matches: query === '(prefers-reduced-motion: reduce)' })))
  send()
  expect(countdown()).toBeNull()
  tick(4999)
  expect(notice().dataset.leaving).toBe('false')
  tick(1)
  expect(notice()).toBeNull()
})

it('clears visible notices when switched off and resumes with new events', () => {
  send()
  expect(notice()).not.toBeNull()
  act(() => writeToastPref(false))
  send()
  expect(host.childElementCount).toBe(0)
  act(() => writeToastPref(true))
  expect(notice()).toBeNull()
  send()
  expect(notice()).not.toBeNull()
})

it('keeps the session choice when storage writes fail', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable') })
  try {
    act(() => writeToastPref(false))
    expect(host.childElementCount).toBe(0)
  } finally {
    write.mockRestore()
  }
})

it('suppresses events for the on-screen project', () => {
  send({ ...milestone, projectId: 'current' })
  expect(notice()).toBeNull()
})

it('shows the kinds of personal data in a saved note as a local notice', () => {
  const event = {
    type: 'knowledge/personal', scopeId: 'project:current', noteId: 'contact',
    found: ['email address', 'phone number'], at: 100,
  }
  send({ type: 'node/event', nodeId: 'linked', event })
  expect(notice()).toBeNull()
  send(event)
  expect(notice().textContent).toBe('Note saved with personal data (email address and phone number).')
  act(() => notice().querySelector('[aria-label="Dismiss notice"]').click())
  tick(300)
  expect(notice()).toBeNull()
  expect(onOpen).not.toHaveBeenCalled()
})
