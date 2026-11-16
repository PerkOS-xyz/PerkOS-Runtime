// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SpeechSetting } from '../src/renderer/src/settings/SpeechSetting'

const models = installed => [
  { id: 'large', label: 'Large', about: 'Understands much better.', credit: 'Made by one', bytes: 671_220_638, installed: installed.includes('large') },
  { id: 'small', label: 'Small', about: 'For a computer with little memory.', credit: 'Made by another', bytes: 104_253_757, installed: installed.includes('small') },
]
let container
let root
let state
let api
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const show = async () => { await act(async () => { root.render(createElement(SpeechSetting)) }); await settle() }
const option = name => [...container.querySelectorAll('[role="radio"]')].find(button => button.textContent.startsWith(name))
const text = () => container.textContent

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  state = { model: 'large', chosen: false, installed: [] }
  api = {
    status: vi.fn(async () => ({ installed: state.installed.includes(state.model), bytes: 1, model: state.model, chosen: state.chosen, models: models(state.installed) })),
    choose: vi.fn(async model => { state.model = model; state.chosen = true }),
    remove: vi.fn(async () => { state.installed = [] }),
  }
  window.runtimeSpeech = api
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals() })

it('shows the model this computer hears with, what it downloads and who made it', async () => {
  await show()
  expect(option('Large').getAttribute('aria-checked')).toBe('true')
  expect(option('Large').textContent).toBe('Large, 671 MB')
  expect(option('Small').getAttribute('aria-checked')).toBe('false')
  expect(option('Small').textContent).toBe('Small, 104 MB')
  expect(text()).toContain('Understands much better.')
  expect(text()).toContain('Downloads the first time you use the microphone. Made by one, with the Silero voice detector.')
  // Nobody chose it: the page says the computer's memory did, and how to change it.
  expect(text()).toContain('Picked for this computer by its memory. Press the other one to change it.')
  // Nothing is downloaded yet, so there is nothing to remove.
  expect(text()).not.toContain('Remove voice model')
})

it('changes the model with one press and says it is the person\'s choice from then on', async () => {
  state.installed = ['large']
  await show()
  expect(text()).toContain('Ready. Made by one')
  // Pressing the one in use asks for nothing.
  await act(async () => { option('Large').click() })
  expect(api.choose).not.toHaveBeenCalled()
  await act(async () => { option('Small').click() })
  await settle()
  expect(api.choose).toHaveBeenCalledWith('small')
  expect(option('Small').getAttribute('aria-checked')).toBe('true')
  expect(text()).toContain('For a computer with little memory.')
  expect(text()).toContain('Downloads the first time you use the microphone. Made by another')
  expect(text()).not.toContain('Picked for this computer')
  // The other model is still on the disk, so it can be removed.
  const remove = [...container.querySelectorAll('button')].find(button => button.textContent === 'Remove voice model')
  await act(async () => { remove.click() })
  await settle()
  expect(api.remove).toHaveBeenCalledTimes(1)
  expect(text()).not.toContain('Remove voice model')
})

it('says why a change was refused, and keeps showing the model in use', async () => {
  api.choose = vi.fn(async () => { throw new Error('Wait for speech to finish before changing the model.') })
  await show()
  await act(async () => { option('Small').click() })
  await settle()
  expect(container.querySelector('[role="alert"]').textContent).toBe('Wait for speech to finish before changing the model.')
  expect(option('Large').getAttribute('aria-checked')).toBe('true')
})

it('shows nothing where the app has no speech, such as a paired phone', async () => {
  delete window.runtimeSpeech
  await show()
  expect(container.innerHTML).toBe('')
})
