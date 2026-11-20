// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RuntimeSection } from '../src/renderer/src/settings/RuntimeSection'

let root, container, runtimes

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  runtimes = { act: vi.fn().mockResolvedValue(undefined) }
  window.perkos = { runtimes, openExternal: vi.fn().mockResolvedValue(undefined) }
})
afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
})

const builtin = {
  id: 'builtin', label: 'Built-in model', where: 'On this computer', local: true, state: 'ready',
  detail: 'Qwen3.5 4B is ready. It starts when an agent talks.', models: ['qwen3.5-4b'], defaultModel: 'qwen3.5-4b',
  actions: [
    { id: 'use:gpt-oss-20b', label: 'Use GPT-OSS 20B' },
    { id: 'remove:gpt-oss-20b', label: 'Delete GPT-OSS 20B (11.6 GB)', confirm: 'Yes, delete GPT-OSS 20B' },
  ],
}
const render = () => act(async () => root.render(<RuntimeSection id="local" title="On this computer" lead="" runtimes={[builtin]} />))
const button = text => [...container.querySelectorAll('button')].find(each => each.textContent === text)
const click = text => act(async () => button(text).click())

it('runs an ordinary button at once', async () => {
  await render()
  await click('Use GPT-OSS 20B')
  expect(runtimes.act).toHaveBeenCalledTimes(1)
  expect(runtimes.act).toHaveBeenCalledWith('builtin', 'use:gpt-oss-20b')
})

it('asks once more before deleting a model, and forgets the question when the person looks away', async () => {
  await render()
  container.querySelector('details').open = true
  expect(button('Delete GPT-OSS 20B (11.6 GB)').className).toBe('ghost')

  // The first press deletes nothing: the button asks.
  await click('Delete GPT-OSS 20B (11.6 GB)')
  expect(runtimes.act).not.toHaveBeenCalled()
  expect(button('Delete GPT-OSS 20B (11.6 GB)')).toBeUndefined()
  expect(button('Yes, delete GPT-OSS 20B').className).toBe('danger')

  // Looking away puts it back: a press much later is a first press again.
  await act(async () => button('Yes, delete GPT-OSS 20B').dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  expect(button('Yes, delete GPT-OSS 20B')).toBeUndefined()
  await click('Delete GPT-OSS 20B (11.6 GB)')
  expect(runtimes.act).not.toHaveBeenCalled()

  // The second press in a row is the answer.
  await click('Yes, delete GPT-OSS 20B')
  expect(runtimes.act).toHaveBeenCalledTimes(1)
  expect(runtimes.act).toHaveBeenCalledWith('builtin', 'remove:gpt-oss-20b')
  // And the button asks again next time.
  expect(button('Delete GPT-OSS 20B (11.6 GB)').className).toBe('ghost')
})

it('stops asking by itself after a few seconds, and on Escape, even when the press came without focus', async () => {
  vi.useFakeTimers()
  try {
    await render()
    container.querySelector('details').open = true
    // A press that arrives with no focus on the button, as an assistive tool sends it.
    expect(document.activeElement).not.toBe(button('Delete GPT-OSS 20B (11.6 GB)'))
    await click('Delete GPT-OSS 20B (11.6 GB)')
    // While it asks, it holds the focus: moving on is what puts it back.
    expect(document.activeElement).toBe(button('Yes, delete GPT-OSS 20B'))

    await act(async () => { vi.advanceTimersByTime(5900) })
    expect(button('Yes, delete GPT-OSS 20B')).toBeDefined()
    await act(async () => { vi.advanceTimersByTime(200) })
    expect(button('Yes, delete GPT-OSS 20B')).toBeUndefined()
    // A press now is a first press again: nothing is deleted.
    await click('Delete GPT-OSS 20B (11.6 GB)')
    expect(runtimes.act).not.toHaveBeenCalled()

    await act(async () => button('Yes, delete GPT-OSS 20B').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(button('Yes, delete GPT-OSS 20B')).toBeUndefined()
    expect(runtimes.act).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
