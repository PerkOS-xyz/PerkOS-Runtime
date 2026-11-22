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
let host, root, receive, onOpen
const tick = ms => act(() => vi.advanceTimersByTime(ms))
const send = (event = milestone) => act(() => receive?.(event))
const notice = () => host.querySelector('.toast')
const pointer = type => act(() => notice().dispatchEvent(new MouseEvent(type, { bubbles: true })))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { onEvent: listener => { receive = listener; return () => { receive = undefined } } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  onOpen = vi.fn()
  act(() => root.render(<Toasts onScreen="current" onOpen={onOpen} />))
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
  tick(6000)
  expect(notice().dataset.leaving).toBe('false')
  const button = notice().querySelector('button')
  act(() => button.focus())
  pointer('pointerout')
  tick(6000)
  expect(notice().dataset.leaving).toBe('false')
  act(() => button.blur())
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

it('keeps a sticky notice until dismissed', () => {
  send({ ...milestone, milestone: 'question' })
  tick(10000)
  expect(notice().dataset.sticky).toBe('true')
  act(() => notice().querySelector('[aria-label="Dismiss notice"]').click())
  tick(300)
  expect(notice()).toBeNull()
  expect(onOpen).not.toHaveBeenCalled()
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
