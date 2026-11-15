// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ModelStep } from '../src/renderer/src/welcome/ModelStep'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: ({ thinking }) => <i data-orb data-thinking={thinking} /> }))

const base = (id, state, more = {}) => ({ id, label: id, where: 'Somewhere', local: id !== 'free', state, detail: '', models: [], defaultModel: '', actions: [], ...more })
const model = (id, label, sizeGb, more = {}) => ({ id, label, sizeGb, thinks: false, needMemoryGb: sizeGb + 2, needDiskGb: sizeGb + 2, haveGb: 0, onDisk: false, inUse: false, recommended: false, fitsMemory: true, fitsDisk: true, ...more })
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
  await act(async () => { root.render(<OnDevice.Provider value={more.onDevice === true}><ModelStep runtimes={runtimes} connections={[kilo]} sparky={more.sparky === null ? undefined : sparky} onDone={done} onOthers={others} onOpenConnections={settings} /></OnDevice.Provider>) })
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

  // The download goes on while the person does: the app opens as soon as it has started.
  await press('Download it')
  expect(act_).toHaveBeenCalledExactlyOnceWith('builtin', 'install:small')
  expect(done).toHaveBeenCalledOnce()
})

it('goes on while the download runs: starting it does not wait for its end', async () => {
  vi.useFakeTimers()
  try {
    // The call that starts a download ends when the download does, minutes later.
    act_.mockReturnValueOnce(new Promise(() => {}))
    await show([builtin(96), free])
    await press('Download it')
    expect(done).not.toHaveBeenCalled()
    expect(button('Download it').disabled).toBe(true)
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(done).toHaveBeenCalledOnce()
    expect(container.querySelector('.error-line')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('says when an earlier download stopped, and goes on from there', async () => {
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { download: { state: 'failed', failure: 'The network dropped.' } })]), free])
  const way = container.querySelector('.asks-way').textContent
  expect(way).toContain('It stopped before the end: The network dropped. It goes on from where it was.')
  await press('Continue the download')
  expect(act_).toHaveBeenCalledExactlyOnceWith('builtin', 'install:small')
  // Paused, with no reason to give.
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { download: { state: 'paused' } })]), free])
  expect(container.querySelector('.asks-way').textContent).toContain('It stopped before the end. It goes on from where it was.')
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

it('offers to connect a subscription that is signed in, and says what that will and will not do', async () => {
  await show([builtin(96), subscription('claude-code', 'Claude Code'), subscription('codex', 'Codex'), free])
  expect(said()).toContain('Claude Code is installed and signed in.')
  expect(said()).toContain('Connect it and I can think with it right now.')
  expect(container.querySelector('.asks-wills').textContent).toContain('Will: answer through your Claude Code, on your plan.')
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
  await show([builtin(96, [model('small', 'Qwen3.5 4B', 2.74, { download: { state: 'running', percent: 42 } })]), free])
  expect(container.querySelector('[role="status"]').textContent).toBe('Qwen3.5 4B: 42%. I will answer as soon as it is here.')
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
  expect(said()).toContain('Finish setting up on the computer.')
  expect(container.querySelector('.asks-way')).toBeNull()
  expect(button('Show other ways')).toBeUndefined()
  // Sparky is not moved from there either.
  expect(update).not.toHaveBeenCalled()
  await press('Back to the app')
  expect(done).toHaveBeenCalledOnce()
})
