// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ModelStep } from '../src/renderer/src/welcome/ModelStep'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: ({ thinking }) => <i data-orb data-thinking={thinking} /> }))

const base = (id, state, more = {}) => ({ id, label: id, where: 'Somewhere', local: id !== 'free', state, detail: '', models: [], defaultModel: '', actions: [], ...more })
const model = (id, label, sizeGb, more = {}) => ({ id, label, section: 'regular', source: 'test/repo', tested: true, sizeGb, thinks: false, needMemoryGb: sizeGb + 2, needDiskGb: sizeGb + 2, haveGb: 0, onDisk: false, inUse: false, recommended: false, fitsMemory: true, fitsDisk: true, ...more })
const builtin = (memoryGb, models = [model('big', 'Big', 11.6, { recommended: true }), model('small', 'Qwen3.5 4B', 2.74)], more = {}) => base('builtin', 'needs-setup', { label: 'Built-in model', builtin: { computer: { system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb, budgetGb: memoryGb * 0.6 }, busy: false, models }, ...more })
const subscription = (id, label) => base(id, 'needs-setup', { label, local: false, subscription: true, actions: [{ id: 'connect', label: `Connect ${label}`, primary: true }], cli: { installed: true, signedIn: true, connected: false, login: 'login' } })
const free = base('free', 'needs-setup')
const kilo = { providerId: 'kilo', label: 'Kilo Gateway', section: 'free', method: 'none', summary: '', caveat: 'Kilo may use messages sent to its free models for training.' }
const sparky = { id: 'sparky', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'builtin', model: '', instructions: '', createdAt: 1 }

let root
let container
let act_
let connect
let update
let refresh
let done
let others
let settings
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  act_ = vi.fn(async () => {}); connect = vi.fn(async () => {}); update = vi.fn(async () => ({})); refresh = vi.fn(async () => [])
  done = vi.fn(); others = vi.fn(); settings = vi.fn()
  window.perkos = { runtimes: { act: act_, refresh }, connections: { connect }, bots: { update }, onEvent: () => () => {} }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos; vi.restoreAllMocks() })

const show = async (runtimes, more = {}) => {
  await act(async () => { root.render(<OnDevice.Provider value={more.onDevice === true}><ModelStep runtimes={runtimes} connections={[kilo]} sparky={more.sparky === null ? undefined : more.sparky ?? sparky} onDone={done} onOthers={others} onOpenConnections={settings} {...(more.onBack === undefined ? {} : { onBack: more.onBack })} /></OnDevice.Provider>) })
  await act(async () => {})
}
const button = label => [...container.querySelectorAll('button')].find(each => each.textContent.trim() === label)
const press = async label => { await act(async () => { button(label).click() }); await act(async () => {}) }
const said = () => container.querySelector('.home-sparky-head').textContent

it('offers two ways when nothing is here: the small model for this computer, and a free one online', async () => {
  await show([builtin(96), free])
  expect(said()).toContain('I need a model to think with.')
  expect(said()).toContain('There are two ways to start.')
  const ways = [...container.querySelectorAll('.asks-way')].map(each => each.textContent)
  expect(ways).toHaveLength(2)
  // The first download is the small one, said with its size, and what it will and will not do.
  expect(ways[0]).toContain('On this computer')
  expect(ways[0]).toContain('Recommended')
  expect(ways[0]).toContain('Qwen3.5 4B, a 2.7 GB download.')
  expect(ways[0]).toContain('Will not: send your messages anywhere.')
  expect(ways[1]).toContain('Starts now, through Kilo Gateway, with no account and no key.')
  expect(ways[1]).toContain('Kilo may use messages sent to its free models for training.')
  // These are the app's own words: Sparky does not show as thinking.
  expect(container.querySelector('[data-orb]').dataset.thinking).not.toBe('true')

  // He is on a model of this computer already: nothing moves him.
  expect(update).not.toHaveBeenCalled()
})

it('goes on while the download runs: starting it does not wait for its end', async () => {
  vi.useFakeTimers()
  try {
    // The call that starts a download ends when the download does, minutes later.
    act_.mockReturnValueOnce(new Promise(() => {}))
    await show([builtin(96), free])
    await press('Download it')
    expect(act_).toHaveBeenCalledExactlyOnceWith('builtin', 'install:small')
    expect(done).not.toHaveBeenCalled()
    // Meanwhile nothing else can be pressed, the ways out included.
    expect(button('Download it').disabled).toBe(true)
    expect(button('Skip for now').disabled).toBe(true)
    expect(button('I have a key or a subscription').disabled).toBe(true)
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(done).toHaveBeenCalledOnce()
    expect(container.querySelector('.error-line')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('stays when the download is over at once: it failed, or was whole already, and the screen shows which', async () => {
  // The runtime does not refuse a download that fails: its call ends, and what it reports says why.
  await show([builtin(96), free])
  await press('Download it')
  expect(act_).toHaveBeenCalledOnce()
  expect(done).not.toHaveBeenCalled()
  expect(button('Download it').disabled).toBe(false)
})

it('does nothing to a screen that was left while the start was awaited', async () => {
  vi.useFakeTimers()
  try {
    act_.mockReturnValueOnce(new Promise(() => {}))
    await show([builtin(96), free])
    await press('Download it')
    act(() => root.unmount())
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(done).not.toHaveBeenCalled()
    root = createRoot(container)
  } finally {
    vi.useRealTimers()
  }
})

it('sets Sparky to the model being fetched when he was on something else', async () => {
  vi.useFakeTimers()
  try {
    act_.mockReturnValueOnce(new Promise(() => {}))
    await show([builtin(96), free], { sparky: { ...sparky, runtime: 'free' } })
    await press('Download it')
    // First him, then the download: the model is for him.
    expect(update).toHaveBeenCalledExactlyOnceWith('sparky', { runtime: 'builtin', model: '' })
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(act_.mock.invocationCallOrder[0])
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(done).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
  // When he cannot be set, the download is not started and the reason shows.
  act_.mockClear(); done.mockClear()
  update.mockRejectedValueOnce(new Error('Agents are changed at the computer itself.'))
  await show([builtin(96), free], { sparky: { ...sparky, runtime: 'free' } })
  await press('Download it')
  expect(act_).not.toHaveBeenCalled()
  expect(container.querySelector('.error-line').textContent).toBe('Agents are changed at the computer itself.')
  expect(done).not.toHaveBeenCalled()
})

it('says when an earlier download stopped, and goes on from there', async () => {
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { haveGb: 1.2, download: { state: 'failed', failure: 'The network dropped' } })]), free])
  const way = container.querySelector('.asks-way').textContent
  expect(way).toContain('It stopped before the end: The network dropped. It goes on from where it was.')
  await press('Continue the download')
  expect(act_).toHaveBeenCalledExactlyOnceWith('builtin', 'install:small')
  // Paused, with no reason to give.
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { haveGb: 1.2, download: { state: 'paused' } })]), free])
  expect(container.querySelector('.asks-way').textContent).toContain('It stopped before the end. It goes on from where it was.')
  // Stopped before its first piece, with no reason: it did not start.
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { download: { state: 'paused' } })]), free])
  expect(container.querySelector('.asks-way').textContent).toContain('It did not start.')
  // Nothing of it was kept: it does not say it goes on from anywhere.
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { download: { state: 'failed', failure: 'The file did not match and was deleted. Try again.' } })]), free])
  expect(container.querySelector('.asks-way').textContent).toContain('It could not start: The file did not match and was deleted. Try again.')
  expect(container.querySelector('.asks-way').textContent).not.toContain('It goes on from where it was.')
  expect(button('Download it')).toBeDefined()
  // Its file is here whole and only what runs it is missing.
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { onDisk: true, haveGb: 2.74 })]), free])
  expect(container.querySelector('.asks-way').textContent).toContain('Qwen3.5 4B is on this computer already, and needs one more download to run.')
})

it('stays, with the reason, when a way cannot start', async () => {
  act_.mockRejectedValueOnce(new Error('Not enough free disk.'))
  connect.mockRejectedValueOnce(new Error('Kilo Gateway did not answer.'))
  await show([builtin(96), free])
  await press('Download it')
  expect(container.querySelector('.error-line').textContent).toBe('Not enough free disk.')
  expect(done).not.toHaveBeenCalled()
  await press('Start online')
  expect(connect).toHaveBeenCalledExactlyOnceWith('kilo')
  expect(container.querySelector('.error-line').textContent).toBe('Kilo Gateway did not answer.')
  expect(done).not.toHaveBeenCalled()
  // The other ways and the way out stay.
  await press('I have a key or a subscription')
  expect(settings).toHaveBeenCalledOnce()
  await press('Show other ways')
  expect(others).toHaveBeenCalledOnce()
  await press('Skip for now')
  expect(done).toHaveBeenCalledOnce()
})

it('is the third question of the first run, with the way back, and stands alone when opened later', async () => {
  const back = vi.fn()
  // In the first run: the line under the mark says it is the last of three, and Back leads to the question before.
  await show([builtin(96), free], { onBack: back })
  const line = container.querySelector('[role="progressbar"]')
  expect([line.getAttribute('aria-label'), [...line.children].map(each => each.dataset.state).join(' ')]).toEqual(['Setup, step 3 of 3', 'done done open'])
  expect([...container.querySelectorAll('.asks-nav button')].map(each => each.textContent)).toEqual(['Back', 'Skip for now'])
  await press('Back')
  expect(back).toHaveBeenCalledOnce()
  expect(done).not.toHaveBeenCalled()
  // With a model ready there is nothing to skip, and the way back stays.
  await show([base('builtin', 'ready', { label: 'Built-in model', models: ['m'], defaultModel: 'm' })], { onBack: back })
  expect([...container.querySelectorAll('.asks-nav button')].map(each => each.textContent)).toEqual(['Back'])

  // Opened later from the app: no line, no way back, and the way out it always had.
  await show([builtin(96), free])
  expect(container.querySelector('[role="progressbar"]')).toBeNull()
  expect([...container.querySelectorAll('.asks-nav button')].map(each => each.textContent)).toEqual(['Skip for now'])
  await show([base('builtin', 'ready', { label: 'Built-in model', models: ['m'], defaultModel: 'm' })])
  expect(container.querySelector('.asks-nav')).toBeNull()
})

it('offers to connect a subscription that is signed in, and says what that will and will not do', async () => {
  await show([builtin(96), subscription('claude-code', 'Claude Code'), subscription('codex', 'Codex'), free])
  expect(said()).toContain('Claude Code is installed and signed in.')
  expect(said()).toContain('Connect it and I can think with it right now.')
  // What the account is billed by is not known here, so it is not said.
  expect(container.querySelector('.asks-wills').textContent).toContain('Will: answer through your Claude Code, with the account it is signed in to.')
  expect(container.querySelector('.asks-wills').textContent).toContain('Will not: read, keep or pass on your sign-in.')
  expect(container.textContent).toContain('Also signed in here: Codex.')
  expect(container.querySelector('.asks-way')).toBeNull()
  // Connecting is the person's press, with the runtime's own action. Nothing connects by itself.
  expect(act_).not.toHaveBeenCalled()
  await press('Connect Claude Code')
  expect(act_).toHaveBeenCalledExactlyOnceWith('claude-code', 'connect')
  expect(done).not.toHaveBeenCalled()
})

it('says what can already answer, moves Sparky to it, and goes on with one press', async () => {
  await show([builtin(96), base('ollama', 'ready', { label: 'Ollama' }), free])
  expect(said()).toContain('Ollama is ready on this computer, so I can think with it right now.')
  await press('Continue')
  expect(done).toHaveBeenCalledOnce()
  // His own model cannot answer and a model online can: he takes that one.
  update.mockClear()
  await show([builtin(96), base('free', 'ready')])
  expect(said()).toContain('A free model online is connected, so I can think with it right now.')
  expect(update).toHaveBeenCalledWith('sparky', { runtime: 'free', model: '' })
})

it('does not offer the model for this computer first when it has little memory, or at all when it cannot run one', async () => {
  await show([builtin(8, [model('small', 'Qwen3.5 4B', 2.74, { recommended: true })]), free])
  expect(said()).toContain('This computer has 8 GB of memory.')
  expect(said()).toContain('Connect a subscription or a model.')
  expect([...container.querySelectorAll('.asks-way')].map(each => each.querySelector('strong').textContent)).toEqual(['Free online'])
  // It stays within reach, with every other way.
  expect(button('Show other ways')).toBeDefined()

  const blocked = builtin(4, [], { state: 'unavailable' })
  blocked.builtin.computer.blocked = 'This computer has 4 GB of memory, and a local model needs 8 GB.'
  await show([blocked, free])
  expect(said()).toContain('This computer has 4 GB of memory, and a local model needs 8 GB.')
  expect(said()).toContain('One online is the way to start.')
  expect(button('Download it')).toBeUndefined()
})

it('says how far a model on its way is, and lets the person go on', async () => {
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { haveGb: 1.16, download: { state: 'running', percent: 97 } })]), free])
  expect(container.querySelector('[role="status"]').textContent).toBe('Qwen3.5 4B: 42%. I will answer as soon as it is here.')
  // The number is on screen and is not read out at every step.
  expect(container.querySelector('[role="status"] [aria-hidden="true"]').textContent).toBe(': 42%')
  expect(button('Download it')).toBeUndefined()
  await press('Continue')
  expect(done).toHaveBeenCalledOnce()
})

it('says so when nothing is here and the internet cannot be reached', async () => {
  const reach = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
  await show([builtin(96), free])
  expect(said()).toContain('I cannot reach the internet.')
  expect(container.querySelector('.asks-way')).toBeNull()
  // Trying again looks at the network and at the models once more.
  reach.mockReturnValue(true)
  await press('Try again')
  expect(refresh).toHaveBeenCalledOnce()
  expect(said()).toContain('There are two ways to start.')
  reach.mockReturnValue(false)
  await act(async () => { window.dispatchEvent(new Event('offline')) })
  expect(said()).toContain('I cannot reach the internet.')
  await press('Open the app without me for now')
  expect(done).toHaveBeenCalledOnce()
})

it('chooses nothing from a paired phone or browser: that is done at the computer', async () => {
  await show([builtin(96), base('free', 'ready')], { onDevice: true })
  expect(said()).toContain('This is chosen at the computer itself.')
  expect(container.querySelector('.asks-way')).toBeNull()
  expect(button('Show other ways')).toBeUndefined()
  // Sparky is not moved from there either.
  expect(update).not.toHaveBeenCalled()
  await press('Back to the app')
  expect(done).toHaveBeenCalledOnce()
})

it('names the model Sparky thinks with, not a higher one he does not use', async () => {
  await show([builtin(96), base('ollama', 'ready', { label: 'Ollama' }), base('free', 'ready')], { sparky: { ...sparky, runtime: 'free' } })
  expect(said()).toContain('A free model online is connected, so I can think with it right now.')
  expect(said()).not.toContain('Ollama')
  // He answers where he is: nothing moves him.
  expect(update).not.toHaveBeenCalled()
})

it('waits for a subscription that is only busy, and puts nothing in its place', async () => {
  const resting = base('claude-code', 'busy', { label: 'Claude Code', local: false, subscription: true, detail: 'Claude Code reached its limit. It is back at 3:40 PM.', cli: { installed: true, signedIn: true, connected: true, login: 'login' } })
  await show([builtin(96), resting, base('free', 'ready')], { sparky: { ...sparky, runtime: 'claude-code' } })
  expect(said()).toContain('I am waiting for Claude Code.')
  expect(said()).toContain('Claude Code reached its limit. It is back at 3:40 PM.')
  expect(update).not.toHaveBeenCalled()
  expect(button('Show other ways')).toBeDefined()
  await press('Continue')
  expect(done).toHaveBeenCalledOnce()
})

it('offers a model on its way to a Sparky who thinks with something else, and takes it only on a press', async () => {
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { haveGb: 1.16, download: { state: 'running' } })]), free], { sparky: { ...sparky, runtime: 'claude-code' } })
  // It is not his until the person says so: nothing is promised and nothing moves him.
  expect(said()).toContain('A model is on its way to this computer.')
  expect(said()).toContain('Shall I think with it when it is here?')
  expect(said()).not.toContain('I will answer as soon as it is here.')
  expect(update).not.toHaveBeenCalled()
  await press('Think with it')
  expect(update).toHaveBeenCalledExactlyOnceWith('sparky', { runtime: 'builtin', model: '' })
  await press('Continue')
  expect(done).toHaveBeenCalledOnce()
})

