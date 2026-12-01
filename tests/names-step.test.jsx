// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useComputer } from '../src/renderer/src/nodes/useComputer'
import { OnDevice } from '../src/renderer/src/remote/device'
import { NamesStep } from '../src/renderer/src/welcome/NamesStep'

vi.mock('../src/renderer/src/settings/AccountSection', () => ({ AccountSection: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: ({ thinking }) => <i data-orb data-thinking={thinking} /> }))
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
  // The core keeps a name without the spaces around it.
  update = vi.fn(async patch => ({ name: 'Ana', introduced: false, ...patch, ...(patch.name === undefined ? {} : { name: patch.name.trim() }) }))
  window.perkos = {
    nodes: { self: async () => ({ id: 'n1', name: 'Ana MacBook' }), rename, builderLimit: async () => 'auto',
      workFolder: async () => ({ path: '/data', defaultPath: '/data', available: true, disks: [] }) },
    router: { takes: async () => false },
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

const press = async (label) => {
  const button = [...container.querySelectorAll('button')].find(each => each.textContent === label)
  await act(async () => { button.click() })
  await act(async () => {})
}
const said = () => container.querySelector('.home-sparky-head').textContent
const mac = { chip: 'Apple M2 Max', system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 96, budgetGb: 57.6 }
const ask = async (done, more = {}) => {
  await act(async () => { root.render(<NamesStep profile={{ name: 'ana', introduced: false }} onDone={done} {...more} />) })
  await act(async () => {})
}
/** Which of the three questions of the first run is open, as the line under the mark says it. */
const step = () => { const line = container.querySelector('[role="progressbar"]'); return [line.getAttribute('aria-label'), [...line.children].map(each => each.dataset.state).join(' ')] }
const link = label => [...container.querySelectorAll('.asks-nav button')].find(each => each.textContent === label)

it('clears what went wrong when the person skips or goes back, and holds both while a name is being saved', async () => {
  // The name could not be saved: skipping leaves it as it was, without the message.
  update.mockRejectedValueOnce(new Error('The profile could not be saved.'))
  await ask(() => {})
  await submit()
  expect(container.querySelector('.error-line')).not.toBeNull()
  await press('Skip')
  expect(container.querySelector('.error-line')).toBeNull()
  // A name for the computer was refused: back on the first question the message is gone.
  rename.mockRejectedValueOnce(new Error('Choose another name.'))
  await press('Rename')
  await type('#names-computer', 'Studio')
  await submit()
  expect(container.querySelector('.error-line').textContent).toBe('Choose another name.')
  await press('Back')
  expect(container.querySelector('.error-line')).toBeNull()
  // While the name is on its way to the core neither way on answers: the save decides what comes next.
  let saved
  update.mockImplementationOnce(() => new Promise(resolve => { saved = resolve }))
  await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  expect(link('Skip').disabled).toBe(true)
  await act(async () => { saved({ name: 'ana', introduced: false }) })
  expect(link('Back').disabled).toBe(false)
  // The line says the step to a screen reader in words, not as a share of the way.
  const line = container.querySelector('[role="progressbar"]')
  expect(['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map(each => line.getAttribute(each))).toEqual(['1', '3', '2', 'Step 2 of 3'])
})

it('does not let Enter held down on Back or Skip answer the question that opens under it', async () => {
  await ask(() => {})
  await press('Skip')
  await press('Back')
  // The name's field took the focus while Enter was still down: the repeats do nothing, a fresh press goes on.
  const field = container.querySelector('#names-you')
  const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
  await act(async () => { field.dispatchEvent(held) })
  expect(held.defaultPrevented).toBe(true)
  const fresh = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { field.dispatchEvent(fresh) })
  expect(fresh.defaultPrevented).toBe(false)
})

it('shows how far the first run is, lets the name be skipped, and leads back from the computer to the name', async () => {
  const done = vi.fn()
  await ask(done)
  expect(step()).toEqual(['Setup, step 1 of 3', 'open ahead ahead'])
  expect(container.querySelector('.asks-progress img').alt).toBe('PerkOS')
  // Skipped: the name stays as the app has it, nothing is saved, and the next question is asked.
  await type('#names-you', 'Someone else')
  await press('Skip')
  expect(update).not.toHaveBeenCalled()
  expect(step()).toEqual(['Setup, step 2 of 3', 'done open ahead'])
  expect(said()).toContain('Good to meet you, ana.')
  expect(said()).toContain('Keep that name?')
  // Back to the first question, with the name as it stands, and on again with a name this time.
  await press('Rename')
  await press('Back')
  expect(step()).toEqual(['Setup, step 1 of 3', 'open ahead ahead'])
  expect(container.querySelector('#names-you').value).toBe('ana')
  expect(container.querySelector('#names-computer')).toBeNull()
  await type('#names-you', 'Ana')
  await submit()
  expect(update).toHaveBeenCalledExactlyOnceWith({ name: 'Ana' })
  expect(said()).toContain('Good to meet you, Ana.')
  // The computer's question opens as it first did, not on the field left open before.
  expect(said()).toContain('Keep that name?')
  await press('Back')
  expect(container.querySelector('#names-you').value).toBe('Ana')
  // Skipping now keeps the name that was saved, not the one the app started with.
  await type('#names-you', 'Nobody')
  await press('Skip')
  expect(update).toHaveBeenCalledOnce()
  expect(said()).toContain('Good to meet you, Ana.')
  await press('Keep it')
  expect(done).toHaveBeenCalledExactlyOnceWith({ name: 'Ana', introduced: true })
})

it('greets without a name when the app has none to call the person by, and opens on the computer when asked to', async () => {
  // The account's name could not be read and the person skipped: "You" is not a name to say.
  await act(async () => { root.render(<NamesStep profile={{ name: 'You', introduced: false }} onDone={() => {}} />) })
  await act(async () => {})
  await press('Skip')
  expect(container.querySelector('.home-sparky-head h1').textContent).toBe('Good to meet you.')
  // Coming back from the question after it, the computer's question is the one that opens.
  act(() => root.unmount()); root = createRoot(container)
  await ask(() => {}, { start: 'computer' })
  expect(step()).toEqual(['Setup, step 2 of 3', 'done open ahead'])
  expect(said()).toContain('Good to meet you, ana.')
  expect(container.querySelector('#names-you')).toBeNull()
})

it('asks the person\'s name alone, then shows the computer to keep with one press', async () => {
  const done = vi.fn()
  await ask(done, { computer: mac })
  // One question at a time: the name first, starting from what the system has. The computer is not asked yet.
  expect(said()).toContain('What should I call you?')
  expect(container.querySelector('#names-you').value).toBe('ana')
  expect(container.querySelector('#names-computer')).toBeNull()
  // These are the app's own words: Sparky does not show as thinking.
  expect(container.querySelector('[data-orb]').dataset.thinking).not.toBe('true')
  await type('#names-you', ' Ana ')
  await submit()
  // The name is kept as soon as it is said. The question still counts as open until the computer is answered.
  expect(update).toHaveBeenCalledExactlyOnceWith({ name: ' Ana ' })
  expect(done).not.toHaveBeenCalled()
  // He answers with the name as it was saved, and shows the computer with what the app read of it.
  expect(said()).toContain('Good to meet you, Ana.')
  expect(said()).toContain('This computer is called Ana MacBook.')
  expect(said()).toContain('Keep that name?')
  expect(container.querySelector('.asks-facts').textContent).toBe('Apple M2 Max · 96 GB of memory')
  expect(container.querySelector('#names-computer')).toBeNull()
  await press('Keep it')
  // Kept as it is: nothing is renamed, and now both questions are answered.
  expect(rename).not.toHaveBeenCalled()
  expect(update).toHaveBeenLastCalledWith({ introduced: true })
  expect(done).toHaveBeenCalledExactlyOnceWith({ name: 'Ana', introduced: true })
})

it('stays on the name when it cannot be saved or is empty', async () => {
  const done = vi.fn()
  await ask(done)
  update.mockRejectedValueOnce(new Error('The profile could not be saved.'))
  await submit()
  expect(container.querySelector('.error-line').textContent).toBe('The profile could not be saved.')
  expect(said()).toContain('What should I call you?')
  // An empty name cannot go on, by the button or by Enter.
  await type('#names-you', '   ')
  expect(container.querySelector('button[type="submit"]').disabled).toBe(true)
  await submit()
  expect(update).toHaveBeenCalledOnce()
  expect(done).not.toHaveBeenCalled()
})

it('renames the computer first, and stays on the question when that name is refused', async () => {
  const done = vi.fn()
  rename.mockRejectedValueOnce(new Error('A computer linked to this one is already called Studio. Choose another name.'))
  await ask(done)
  await submit()
  update.mockClear()
  await press('Rename')
  expect(said()).toContain('What should I call it?')
  expect(container.querySelector('#names-computer').value).toBe('Ana MacBook')
  await type('#names-computer', 'Studio')
  await submit()
  expect(container.querySelector('.error-line').textContent).toBe('A computer linked to this one is already called Studio. Choose another name.')
  // Not marked as asked: the person changes the name and goes on.
  expect(update).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
  await type('#names-computer', 'Travel laptop')
  await submit()
  expect(rename).toHaveBeenLastCalledWith('Travel laptop')
  expect(update).toHaveBeenCalledExactlyOnceWith({ introduced: true })
  expect(done).toHaveBeenCalledOnce()
  expect(said()).toContain('This computer is called Travel laptop.')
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
  // From the field, the way on without renaming stays one press away: whatever is typed there is left alone.
  await type('#names-computer', 'Something else')
  await press('Keep it as it is')
  expect(rename).toHaveBeenCalledTimes(4)
  expect(update).toHaveBeenLastCalledWith({ introduced: true })
})

it('goes on with the field as it came when nothing was typed in it', async () => {
  const done = vi.fn()
  await ask(done)
  await submit()
  await press('Rename')
  await submit()
  expect(rename).not.toHaveBeenCalled()
  expect(done).toHaveBeenCalledOnce()
})

it('asks for the computer\'s name when the app has not said what it is called', async () => {
  // The computer's name has not arrived yet: there is no name to keep, so he asks for one, and what is typed counts.
  let arrive
  window.perkos.nodes.self = () => new Promise(resolve => { arrive = resolve })
  const done = vi.fn()
  await ask(done)
  await submit()
  expect(said()).not.toContain('This computer is called')
  expect(said()).not.toContain('Keep that name?')
  expect(said()).toContain('What should I call this computer?')
  await type('#names-computer', 'Studio')
  // The name arrives after the person started typing: the field and what they typed stay.
  await act(async () => { arrive({ id: 'n1', name: 'Ana MacBook' }) })
  expect(container.querySelector('#names-computer').value).toBe('Studio')
  await submit()
  expect(rename).toHaveBeenCalledExactlyOnceWith('Studio')
  expect(done).toHaveBeenCalledOnce()
})

it('offers the name to keep as soon as it arrives, when nothing was typed', async () => {
  let arrive
  window.perkos.nodes.self = () => new Promise(resolve => { arrive = resolve })
  await ask(vi.fn())
  await submit()
  expect(container.querySelector('#names-computer')).not.toBeNull()
  await act(async () => { arrive({ id: 'n1', name: 'Ana MacBook' }) })
  expect(container.querySelector('#names-computer')).toBeNull()
  expect(said()).toContain('This computer is called Ana MacBook.')
  expect(said()).toContain('Keep that name?')
})

it('still lets the person go on when the computer\'s name cannot be read', async () => {
  window.perkos.nodes.self = () => Promise.reject(new Error('This computer could not be read.'))
  const done = vi.fn()
  await ask(done)
  await submit()
  expect(said()).toContain('What should I call this computer?')
  expect(said()).not.toContain('Keep that name?')
  // Going on without a name renames nothing; a typed one is sent.
  await press('Keep it as it is')
  expect(rename).not.toHaveBeenCalled()
  expect(done).toHaveBeenCalledOnce()
  await type('#names-computer', 'Studio')
  await submit()
  expect(rename).toHaveBeenCalledExactlyOnceWith('Studio')
})

const settings = async (onDevice = false) => {
  await act(async () => { root.render(<OnDevice.Provider value={onDevice}><SettingsView tab="computer" onTab={() => {}} runtimes={[]} connections={[]} bots={[]} profile={{ name: 'Ana', introduced: true }} onProfile={() => {}} onRunSetup={() => {}} /></OnDevice.Provider>) })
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
