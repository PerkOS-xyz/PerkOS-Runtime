// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SpeechSetting } from '../src/renderer/src/settings/SpeechSetting'
import { setVoiceLive } from '../src/renderer/src/chat/voice-settings'

// What is on the disk of each model: all of one that is installed, else what a test says arrived of it.
const models = (installed, kept = {}) => [
  { id: 'large', label: 'Large', about: 'Understands much better.', credit: 'Made by one', bytes: 671_220_638, installed: installed.includes('large'), kept: installed.includes('large') ? 671_220_638 : kept.large ?? 0 },
  { id: 'small', label: 'Small', about: 'For a computer with little memory.', credit: 'Made by another', bytes: 104_253_757, installed: installed.includes('small'), kept: installed.includes('small') ? 104_253_757 : kept.small ?? 0 },
]
let container
let root
let state
let api
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const show = async () => { await act(async () => { root.render(createElement(SpeechSetting)) }); await settle() }
const option = name => [...container.querySelectorAll('[role="radio"]')].find(button => button.textContent.startsWith(name))
const text = () => container.textContent
const button = name => [...container.querySelectorAll('button')].find(each => each.textContent === name)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.localStorage.clear()
  state = { model: 'large', chosen: false, fits: 'large', installed: [] }
  api = {
    status: vi.fn(async () => ({ installed: state.installed.includes(state.model), bytes: 1, model: state.model, chosen: state.chosen, fits: state.fits, models: models(state.installed, state.kept), ...(state.progress === undefined ? {} : { progress: state.progress }) })),
    choose: vi.fn(async model => { state.model = model; state.chosen = true }),
    remove: vi.fn(async () => { state.installed = []; state.kept = {} }),
    ready: vi.fn(async () => { state.installed = [...state.installed, state.model] }),
    pause: vi.fn(async () => {}),
  }
  window.runtimeSpeech = api
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals() })

it('shows and saves the shared preference for starting chats in Live', async () => {
  await show()
  const toggle = container.querySelector('[role="switch"][aria-label="Start chats in live conversation"]')
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  await act(async () => { toggle.click() })
  expect(window.localStorage.getItem('perkos.voice.live')).toBe('0')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  await act(async () => { setVoiceLive(true) })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
})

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
  expect(text()).not.toContain('Remove both voice models')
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

it('offers the large model where the small one stayed in use on a computer with the memory, and says what pressing it costs', async () => {
  state = { model: 'small', chosen: false, fits: 'large', installed: ['small'] }
  await show()
  expect(option('Small').getAttribute('aria-checked')).toBe('true')
  expect(text()).toContain('This computer has the memory for the large one, which understands much better. Press Large to use it: it downloads 671 MB the first time you use the microphone.')
  expect(text()).not.toContain('Picked for this computer')
  await act(async () => { option('Large').click() })
  await settle()
  expect(api.choose).toHaveBeenCalledWith('large')
  expect(text()).not.toContain('This computer has the memory')
  expect(text()).toContain('Downloads the first time you use the microphone. Made by one')
})

it('says a download is running and how far it is, and names both models when both would be removed', async () => {
  state = { model: 'large', chosen: true, fits: 'large', installed: [], progress: 37 }
  await show()
  expect(text()).toContain('Downloading, 37%. Made by one')
  expect(text()).not.toContain('Downloads the first time')
  act(() => root.unmount()); root = createRoot(container)
  state = { model: 'large', chosen: true, fits: 'large', installed: ['large', 'small'] }
  await show()
  expect(text()).toContain('Ready. Made by one')
  expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Remove both voice models')).toBe(true)
})

it('reads again while it is open, so a download started from the microphone shows here', async () => {
  vi.useFakeTimers()
  try {
    await show()
    expect(text()).toContain('Downloads the first time you use the microphone.')
    state.progress = 12
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999) })
    expect(api.status).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(text()).toContain('Downloading, 12%.')
    state.progress = undefined; state.installed = ['large']
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(text()).toContain('Ready.')
    const reads = api.status.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999) })
    expect(api.status).toHaveBeenCalledTimes(reads)
    act(() => root.unmount()); root = createRoot(container)
    await vi.advanceTimersByTimeAsync(10_000)
    // Closed: it stops asking.
    expect(api.status.mock.calls.length).toBe(reads)
  } finally { vi.useRealTimers() }
})


it('downloads the model from here without the microphone, shows how far it is, pauses it and goes on', async () => {
  vi.useFakeTimers()
  try {
    let end
    api.ready = vi.fn(() => new Promise((resolve, reject) => { end = { resolve, reject } }))
    await show()
    expect(button('Pause download')).toBeUndefined()
    await act(async () => { button('Download now').click() })
    // Asked for and not yet moving: the page says so at once, and the way to stop it is already there.
    expect(text()).toContain('Starting the download. Made by one')
    expect(button('Download now')).toBeUndefined()
    state.progress = 20
    await act(async () => { await vi.advanceTimersByTimeAsync(450) })
    expect(text()).toContain('Downloading, 20%.')
    await act(async () => { button('Pause download').click() })
    expect(api.pause).toHaveBeenCalledTimes(1)
    // The download ends early because the person asked: that is not an error on this page.
    state.progress = undefined; state.kept = { large: 134_244_128 }
    await act(async () => { end.reject(new Error('The voice model download is paused. What arrived is kept, and it goes on from there.')); await vi.advanceTimersByTimeAsync(10) })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(text()).toContain('20% downloaded. The rest downloads the next time you use the microphone. Made by one')
    expect(button('Pause download')).toBeUndefined()
    // What arrived can be thrown away, and is named as what it is: there is no whole model to remove.
    expect(button('Remove what was downloaded')).toBeDefined()
    expect(button('Remove voice model')).toBeUndefined()
    await act(async () => { button('Continue download').click() })
    expect(api.ready).toHaveBeenCalledTimes(2)
    expect(button('Remove what was downloaded')).toBeUndefined()
    state.installed = ['large']
    await act(async () => { end.resolve(); await vi.advanceTimersByTimeAsync(10) })
    expect(text()).toContain('Ready. Made by one')
    expect(button('Pause download')).toBeUndefined()
    expect(button('Continue download')).toBeUndefined()
    expect(button('Download now')).toBeUndefined()
    expect(button('Remove voice model')).toBeDefined()
  } finally { vi.useRealTimers() }
})

it('says why a download asked for here failed, and offers it again', async () => {
  api.ready = vi.fn(async () => { throw new Error('The download failed with HTTP 503.') })
  await show()
  await act(async () => { button('Download now').click() })
  await settle()
  expect(container.querySelector('[role="alert"]').textContent).toBe('The download failed with HTTP 503.')
  expect(button('Download now')).toBeDefined()
  // Asking again clears what the last try said.
  api.ready = vi.fn(() => new Promise(() => {}))
  await act(async () => { button('Download now').click() })
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

it('pauses from here a download the microphone started, and takes away what a pause left', async () => {
  state = { model: 'large', chosen: true, fits: 'large', installed: [], progress: 37 }
  // Pausing does what the app does: the download is no longer running, and what arrived is on the disk.
  api.pause = vi.fn(async () => { state.progress = undefined; state.kept = { large: 250_000_000 } })
  await show()
  expect(button('Download now')).toBeUndefined()
  // Nothing is removed under a download.
  expect(button('Remove what was downloaded')).toBeUndefined()
  await act(async () => { button('Pause download').click() })
  await settle()
  expect(api.pause).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(text()).toContain('37% downloaded.')
  expect(button('Pause download')).toBeUndefined()
  expect(button('Continue download')).toBeDefined()
  await act(async () => { button('Remove what was downloaded').click() })
  await settle()
  expect(api.remove).toHaveBeenCalledTimes(1)
  expect(text()).toContain('Downloads the first time you use the microphone.')
  expect(button('Download now')).toBeDefined()
})

it('offers no download for a model that is already here', async () => {
  state.installed = ['large']
  await show()
  expect(button('Download now')).toBeUndefined()
  expect(button('Continue download')).toBeUndefined()
  expect(button('Pause download')).toBeUndefined()
})

it('shows a failure that came after a pause which had nothing left to pause', async () => {
  let end
  api.ready = vi.fn(() => new Promise((resolve, reject) => { end = { resolve, reject } }))
  await show()
  await act(async () => { button('Download now').click() })
  await act(async () => { button('Pause download').click() })
  await settle()
  // The files were already here and the model would not load: that is not the pause, and it is said.
  await act(async () => { end.reject(new Error('The model could not be loaded.')) })
  await settle()
  expect(container.querySelector('[role="alert"]').textContent).toBe('The model could not be loaded.')
})

it('lets what a paused download left be removed after the other model was chosen, and says a small start as it is', async () => {
  state = { model: 'small', chosen: true, fits: 'large', installed: [], kept: { large: 335_000_000 } }
  await show()
  // Of the model in use nothing arrived: it is offered whole. What is on the disk is of the other one.
  expect(text()).toContain('Downloads the first time you use the microphone.')
  expect(button('Download now')).toBeDefined()
  expect(button('Remove what was downloaded')).toBeDefined()
  act(() => root.unmount()); root = createRoot(container)
  state = { model: 'large', chosen: true, fits: 'large', installed: ['small'], kept: { large: 1_000_000 } }
  await show()
  expect(text()).toContain('Less than 1% downloaded.')
  // Every byte arrived and the file is not yet checked: that is not said as all of it.
  act(() => root.unmount()); root = createRoot(container)
  state = { model: 'large', chosen: true, fits: 'large', installed: ['small'], kept: { large: 671_220_638 } }
  await show()
  expect(text()).toContain('99% downloaded.')
  expect(button('Continue download')).toBeDefined()
  // A whole model is here too: removing takes both, and is named by the model.
  expect(button('Remove voice model')).toBeDefined()
  expect(button('Remove what was downloaded')).toBeUndefined()
})

it('offers no removal while a download is running, even with another model here', async () => {
  state = { model: 'large', chosen: true, fits: 'large', installed: ['small'], progress: 5 }
  await show()
  expect(button('Pause download')).toBeDefined()
  expect(button('Remove voice model')).toBeUndefined()
})
