// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useComputer } from '../src/renderer/src/nodes/useComputer'
import { OnDevice } from '../src/renderer/src/remote/device'
import { NamesStep } from '../src/renderer/src/welcome/NamesStep'

vi.mock('../src/renderer/src/settings/AccountSection', () => ({ AccountSection: () => null }))
const { SettingsView } = await import('../src/renderer/src/settings/SettingsView')

let root
let container
let rename
let update
let listeners
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  listeners = []
  // The core answers with the name and tells every open window, this one included.
  rename = vi.fn(async name => {
    const called = name.trim() === '' ? 'Ana MacBook' : name.trim()
    for (const tell of listeners) tell({ type: 'computer-name', name: called })
    return { id: 'n1', name: called }
  })
  update = vi.fn(async patch => ({ name: 'Ana', introduced: false, ...patch }))
  window.perkos = {
    nodes: { self: async () => ({ id: 'n1', name: 'Ana MacBook' }), rename },
    profile: { update },
    onEvent: fn => { listeners.push(fn); return () => {} },
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

const type = async (selector, value) => {
  const element = container.querySelector(selector)
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
}
const submit = async (selector = 'form') => { await act(async () => { container.querySelector(selector).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await act(async () => {}) }

it('asks once what to call the person and the computer, starting from what the system has', async () => {
  const done = vi.fn()
  await act(async () => { root.render(<NamesStep profile={{ name: 'ana', introduced: false }} onDone={done} />) })
  await act(async () => {})
  expect(container.querySelector('#names-you').value).toBe('ana')
  expect(container.querySelector('#names-computer').value).toBe('Ana MacBook')
  // Going on without typing keeps the computer's name as it is: nothing is renamed, and the question is answered.
  await submit()
  expect(rename).not.toHaveBeenCalled()
  expect(update).toHaveBeenCalledExactlyOnceWith({ name: 'ana', introduced: true })
  expect(done).toHaveBeenCalledExactlyOnceWith({ name: 'ana', introduced: true })
})

it('names the computer first, and stays on the question when that name is refused', async () => {
  const done = vi.fn()
  rename.mockRejectedValueOnce(new Error('A computer linked to this one is already called Studio. Choose another name.'))
  await act(async () => { root.render(<NamesStep profile={{ name: 'ana', introduced: false }} onDone={done} />) })
  await act(async () => {})
  await type('#names-you', 'Ana')
  await type('#names-computer', 'Studio')
  await submit()
  expect(container.querySelector('.error-line').textContent).toBe('A computer linked to this one is already called Studio. Choose another name.')
  // Not marked as asked: the person changes the name and goes on.
  expect(update).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
  await type('#names-computer', 'Travel laptop')
  await submit()
  expect(rename).toHaveBeenLastCalledWith('Travel laptop')
  expect(update).toHaveBeenCalledExactlyOnceWith({ name: 'Ana', introduced: true })
  expect(done).toHaveBeenCalledOnce()
  // The computer was renamed and then something else failed: changing their mind renames it back.
  update.mockRejectedValueOnce(new Error('The profile could not be saved.'))
  await type('#names-computer', 'Workshop')
  await submit()
  expect(rename).toHaveBeenLastCalledWith('Workshop')
  expect(container.querySelector('.error-line').textContent).toBe('The profile could not be saved.')
  // Back to the very name it had when the question opened: that is a change now, and it is sent.
  await type('#names-computer', 'Ana MacBook')
  await submit()
  expect(rename).toHaveBeenLastCalledWith('Ana MacBook')
  expect(rename).toHaveBeenCalledTimes(4)
  // An empty name for the person cannot go on.
  await type('#names-you', '   ')
  expect(container.querySelector('button[type="submit"]').disabled).toBe(true)
})

it('names the computer as typed even before the app has said what it is called', async () => {
  // The computer's name has not arrived yet: what the person types still counts.
  window.perkos.nodes.self = () => new Promise(() => {})
  const done = vi.fn()
  await act(async () => { root.render(<NamesStep profile={{ name: 'ana', introduced: false }} onDone={done} />) })
  await type('#names-computer', 'Studio')
  await submit()
  expect(rename).toHaveBeenCalledExactlyOnceWith('Studio')
  expect(done).toHaveBeenCalledOnce()
})

const settings = async (onDevice = false) => {
  await act(async () => { root.render(<OnDevice.Provider value={onDevice}><SettingsView tab="profile" onTab={() => {}} runtimes={[]} connections={[]} bots={[]} profile={{ name: 'Ana', introduced: true }} onProfile={() => {}} onRunSetup={() => {}} /></OnDevice.Provider>) })
  await act(async () => {})
}

it('lets a computer already in use be named in Settings, at the computer itself', async () => {
  await settings()
  const field = container.querySelector('#computer-name')
  expect(field.value).toBe('Ana MacBook')
  const save = () => field.closest('form').querySelector('button[type="submit"]')
  // Nothing to save until it changes.
  expect(save().disabled).toBe(true)
  // The same name written with other spacing is not a change.
  await type('#computer-name', ' Ana  MacBook ')
  expect(save().disabled).toBe(true)
  await type('#computer-name', 'Studio')
  expect(save().disabled).toBe(false)
  await submit('form[aria-labelledby="computer-name-title"]')
  expect(rename).toHaveBeenCalledExactlyOnceWith('Studio')
  expect(container.querySelector('#computer-name').value).toBe('Studio')
  // Cleared: the system's own name comes back and shows.
  await type('#computer-name', '')
  await submit('form[aria-labelledby="computer-name-title"]')
  expect(rename).toHaveBeenLastCalledWith('')
  expect(container.querySelector('#computer-name').value).toBe('Ana MacBook')
})

it('only shows the computer\'s name on a paired phone or browser', async () => {
  await settings(true)
  expect(container.querySelector('#computer-name')).toBeNull()
  expect(container.textContent).toContain('Ana MacBook')
  // Renamed at the computer while the phone has the page open: it follows.
  await act(async () => { for (const tell of listeners) tell({ type: 'computer-name', name: 'Studio' }) })
  expect(container.textContent).toContain('Studio')
  expect(container.textContent).not.toContain('Ana MacBook')
})

it('shows the new name in an open window as soon as the computer is renamed', async () => {
  const Shown = () => <output>{useComputer().name ?? ''}</output>
  await act(async () => { root.render(<Shown />) })
  await act(async () => {})
  expect(container.querySelector('output').textContent).toBe('Ana MacBook')
  await act(async () => { for (const tell of listeners) tell({ type: 'computer-name', name: 'Studio' }) })
  expect(container.querySelector('output').textContent).toBe('Studio')
  // A new version of the app does not put the old name back.
  await act(async () => { for (const tell of listeners) tell({ type: 'computer', computer: { version: 'abc1234' } }) })
  expect(container.querySelector('output').textContent).toBe('Studio')
})
