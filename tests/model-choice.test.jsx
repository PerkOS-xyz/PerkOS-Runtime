// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelSwitch } from '../src/renderer/src/chat/ModelSwitch'
import { AgentsView } from '../src/renderer/src/agents/AgentsView'
import { OnDevice } from '../src/renderer/src/remote/device'
import { isTrustedRoute, modelGroups, modelName, modelPlace, modelRouteClass, modelValue, readModelValue, ROUTE_CLASSES } from '../src/shared/model-choice'

const runtime = (id, label, more = {}) => ({ id, label, where: more.local === false ? 'Online, with your key' : 'On this computer', local: true, state: 'ready', detail: 'Ready.', models: ['fast', 'careful'], defaultModel: 'fast', actions: [], ...more })
const runtimes = [runtime('builtin', 'Built-in model'), runtime('ollama', 'Ollama', { state: 'needs-setup', models: [], defaultModel: '' }), runtime('free', 'Free models', { local: false, models: ['open-large'], defaultModel: 'open-large' }), runtime('codex', 'Codex', { local: false, models: [], defaultModel: '' })]
const sparky = { id: 'sparky', name: 'Sparky', role: '', runtime: 'builtin', model: '', instructions: '', createdAt: 1 }

describe('the models an agent can think with', () => {
  it('lists what is on this computer first, then what is online', () => {
    const groups = modelGroups(runtimes, sparky)
    expect(groups.map(group => group.label)).toEqual(['On this computer', 'Online'])
    expect(groups[0].options.map(option => [option.label, option.ready])).toEqual([['Built-in model · Default (fast)', true], ['Built-in model · fast', true], ['Built-in model · careful', true], ['Ollama · needs setup', false]])
    expect(groups[1].options.map(option => option.label)).toEqual(['Free models · Default (open-large)', 'Free models · open-large', 'Codex · Default'])
  })

  it('always holds what is in use, even when the computer no longer offers it', () => {
    // A model typed by hand, a runtime that stopped being ready, and a runtime that is gone.
    expect(modelGroups(runtimes, { runtime: 'builtin', model: 'my-own' })[0].options.map(option => option.model)).toContain('my-own')
    expect(modelGroups(runtimes, { runtime: 'ollama', model: 'llama3' })[0].options.at(-1)).toMatchObject({ label: 'Ollama · llama3', ready: false })
    expect(modelGroups(runtimes, { runtime: 'gone', model: 'x' }).at(-1)).toEqual({ label: 'In use', options: [{ value: modelValue('gone', 'x'), label: 'gone · x · not available', runtime: 'gone', model: 'x', ready: false }] })
  })

  it('keeps a runtime and a model in one value, whatever the model is called', () => {
    for (const [id, model] of [['builtin', ''], ['free', 'org/model:tag'], ['codex', 'a model with spaces']]) expect(readModelValue(modelValue(id, model))).toEqual({ runtime: id, model })
    expect(readModelValue('alone')).toEqual({ runtime: 'alone', model: '' })
  })

  it('says in a word where answers come from, and names what is used', () => {
    expect(modelPlace(runtimes[0])).toBe('Local')
    expect(modelPlace(runtimes[2])).toBe('Online')
    expect(modelPlace(undefined)).toBe('Not available')
    expect(modelName(runtimes[0], 'builtin', '')).toBe('Built-in model · fast')
    expect(modelName(runtimes[0], 'builtin', 'careful')).toBe('Built-in model · careful')
    expect(modelName(runtimes[3], 'codex', '')).toBe('Codex')
    expect(modelName(undefined, 'gone', 'x')).toBe('gone · x')
  })

  it('leaves routes without declared information unknown', () => {
    expect(modelRouteClass(undefined)).toBeUndefined()
    expect(modelRouteClass(runtime('session', 'Outside session'), '')).toBeUndefined()
    const free = runtime('free', 'Free models', {
      routeClass: 'free', providerRouteClasses: { keyless: 'free', keyed: 'paid-api' },
    })
    expect(modelRouteClass(free)).toBe('free')
    expect(modelRouteClass(free, 'keyed/a model')).toBe('paid-api')
  })

  it('trusts only known route classes selected on this computer', () => {
    expect(isTrustedRoute(undefined, ROUTE_CLASSES)).toBe(false)
    expect(isTrustedRoute('paid-api', ['local', 'paid-api'])).toBe(true)
    expect(isTrustedRoute('free', ['local', 'paid-api'])).toBe(false)
  })
})

describe('the switch in the box', () => {
  let root
  let container
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(() => { act(() => root.unmount()); container.remove() })
  const pick = async (value) => {
    const select = container.querySelector('select')
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value); select.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  it('shows where Sparky thinks and switches when another is picked', async () => {
    const changed = vi.fn()
    await act(async () => { root.render(<ModelSwitch bot={sparky} runtimes={runtimes} onChange={changed} />) })
    expect(container.querySelector('.model-switch').dataset.place).toBe('Local')
    expect(container.querySelector('.model-switch-place').textContent).toBe('Local')
    expect(container.querySelector('select').selectedOptions[0].textContent).toBe('Built-in model · Default (fast)')
    // What is not ready is shown and cannot be picked.
    expect([...container.querySelectorAll('option')].filter(option => option.disabled).map(option => option.textContent)).toEqual(['Ollama · needs setup'])
    await pick(modelValue('free', 'open-large'))
    expect(changed).toHaveBeenCalledExactlyOnceWith('free', 'open-large')

    await act(async () => { root.render(<ModelSwitch bot={{ ...sparky, runtime: 'free', model: 'open-large' }} runtimes={runtimes} onChange={changed} />) })
    expect(container.querySelector('.model-switch').dataset.place).toBe('Online')
    expect(container.querySelector('select').selectedOptions[0].textContent).toBe('Free models · open-large')
  })

  it('cannot be switched while an answer is on its way, and only says what is in use on a paired phone or browser', async () => {
    await act(async () => { root.render(<ModelSwitch bot={sparky} runtimes={runtimes} disabled onChange={() => {}} />) })
    expect(container.querySelector('select').disabled).toBe(true)
    await act(async () => { root.render(<OnDevice.Provider value><ModelSwitch bot={sparky} runtimes={runtimes} onChange={() => {}} /></OnDevice.Provider>) })
    expect(container.querySelector('select')).toBeNull()
    expect(container.querySelector('.model-switch-name').textContent).toBe('Built-in model · fast')
    // Nothing to think with here: it says so.
    await act(async () => { root.render(<ModelSwitch bot={{ ...sparky, runtime: 'gone' }} runtimes={runtimes} onChange={() => {}} />) })
    expect(container.querySelector('.model-switch').dataset.place).toBe('Not available')
    expect(container.querySelector('select').selectedOptions[0].textContent).toBe('gone · not available')
  })
})

it('shows the route class for each agent’s selected provider on its card', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  const noop = () => {}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', {
    stats: { get: async () => ({ week: {} }) },
    runtimes: { refresh: async () => {} },
    onEvent: () => noop,
  })
  try {
    const runtimeStatus = runtime('free', 'Free models', { local: false, routeClass: 'free', providerRouteClasses: { keyed: 'paid-api' } })
    await act(async () => root.render(<AgentsView local={{
      agents: [{ ...sparky, runtime: 'free', model: 'keyed/lab/model' }],
      runtimes: [runtimeStatus],
    }} nodes={[]} teams={{}} activity={{}} onChat={noop} onEdit={noop} onNew={noop} />))
    expect(container.querySelector('.agent-card').textContent).toContain('Paid API')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
