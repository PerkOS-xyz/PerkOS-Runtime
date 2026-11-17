// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'

vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: () => null }))
vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))

it('edits a linked computer’s agent from Agents and updates its card when the save returns', async () => {
  const studio = { id: 'studio', name: 'Mac Studio', state: 'online' }
  const agent = { id: 'coder', name: 'Studio coder', role: 'builder', runtime: 'codex', model: '', instructions: '', createdAt: 1 }
  const remoteRuntime = { id: 'codex', label: 'Studio Codex', state: 'ready', models: [], actions: [] }
  const call = vi.fn(async (_id, method) => {
    if (method === 'bots.list') return [agent]
    if (method === 'runtimes.list') return [remoteRuntime]
    if (method === 'home.summary') return { agents: [] }
    if (method === 'bots.update') return { ...agent, name: 'Studio reviewer' }
    return []
  })
  const empty = async () => []
  const localUpdate = vi.fn()
  const container = document.createElement('div')
  const root = createRoot(container)
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', {
    bots: { list: async () => [{ ...agent, name: 'Local coder' }], update: localUpdate },
    runtimes: { list: empty },
    connections: { list: empty },
    profile: { get: async () => ({ name: 'Person', introduced: true }) },
    orgs: { list: async () => ({ orgs: [{ id: 'default', name: 'My business' }], activeOrgId: 'default' }) },
    projects: { list: empty, overview: empty },
    tasks: { work: empty },
    checks: { list: empty },
    chats: { live: empty, history: empty },
    home: { summary: async () => ({ projects: [], agents: [] }) },
    folders: { info: async () => ({}) },
    brakes: { get: async () => ({ stopped: false }) },
    nodes: { self: async () => ({ id: 'local', name: 'This Mac' }), list: async () => [studio], call },
    onEvent: () => () => {},
  })

  const button = (within, label) => [...within.querySelectorAll('button')].find(item => item.textContent.trim() === label)
  const studioSection = () => container.querySelector('section[aria-label="Mac Studio"]')
  const dialog = () => container.querySelector('[role="dialog"]')
  try {
    await act(async () => root.render(<App />))
    await act(async () => vi.advanceTimersByTimeAsync(10001))
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', metaKey: true })))
    call.mockClear()
    await act(async () => button(studioSection(), 'Edit').click())
    expect(dialog().querySelector('h2').textContent).toBe('Edit Studio coder on Mac Studio')
    expect(call).toHaveBeenCalledWith(studio.id, 'runtimes.list')

    await act(async () => {
      const input = dialog().querySelector('#bot-name')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Studio reviewer')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(dialog(), 'Save').click())

    expect(call).toHaveBeenCalledWith(studio.id, 'bots.update', [agent.id, { name: 'Studio reviewer' }])
    expect(localUpdate).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(studioSection().textContent).toContain('Studio reviewer')
    expect(studioSection().textContent).not.toContain('Studio coder')
    expect(container.querySelector('section[aria-label="This computer"]').textContent).toContain('Local coder')
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
