// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { BotDialog } from '../src/renderer/src/BotDialog'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null, avatarImage: () => undefined }))

const nodes = [
  { id: 'studio', name: 'Studio Mac', state: 'online', url: 'http://studio:3170', queued: [] },
  { id: 'laptop', name: 'Laptop', state: 'offline', url: 'http://laptop:3170', queued: [] },
]
const runtime = { id: 'remote-model', label: 'Studio model', where: 'Studio Mac', state: 'ready', models: ['studio-large'], defaultModel: 'studio-large' }
let root, container, call
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  call = vi.fn(async (_id, method, args) => {
    if (method === 'runtimes.list') return [runtime]
    if (method === 'bots.create') return { id: 'new-agent', ...args[0], createdAt: 1 }
    throw new Error(`Unexpected method ${method}`)
  })
  window.perkos = {
    nodes: { self: vi.fn().mockResolvedValue({ name: 'Here' }), call },
    bots: { create: vi.fn().mockResolvedValue({ id: 'local' }) },
    onEvent: () => () => {},
  }
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete window.perkos })

const render = () => act(async () => root.render(<NodesView nodes={nodes} teams={{ studio: { bots: [], runtimes: [] } }} onChat={() => {}} />))
const button = text => [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const change = async (selector, value) => {
  const field = container.querySelector(selector)
  const prototype = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

it('offers creation on each linked computer, disabling it offline with an explanation', async () => {
  await render()
  const online = container.querySelector('[aria-label="Studio Mac"]')
  const offline = container.querySelector('[aria-label="Laptop"]')
  expect([...online.querySelectorAll('button')].find(item => item.textContent === 'Add an agent').disabled).toBe(false)
  const disabled = [...offline.querySelectorAll('button')].find(item => item.textContent === 'Add an agent')
  expect(disabled.disabled).toBe(true)
  expect(container.querySelector(`[id="${disabled.getAttribute('aria-describedby')}"]`).textContent).toBe('Connect Laptop to add an agent.')
})

it('offers the target computer runtimes, sends the typed fields there, and shows its agent immediately', async () => {
  await render()
  await click('Add an agent')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('New agent on Studio Mac')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect([...container.querySelector('#bot-runtime').options].map(item => item.value)).toEqual(['remote-model'])
  expect(container.querySelector('#bot-model').textContent).toContain('studio-large')
  await change('#bot-name', 'Extra researcher')
  await change('[aria-label="Or describe the role"]', 'Analyst')
  await change('#bot-model', 'studio-large')
  await change('#bot-limit', '200000')
  await change('#bot-instructions', 'Check the sources.')
  await click('Create agent')
  expect(call).toHaveBeenCalledWith('studio', 'bots.create', [expect.objectContaining({ name: 'Extra researcher', role: 'Analyst', runtime: 'remote-model', model: 'studio-large', dailyTokens: 200000, instructions: 'Check the sources.', avatar: expect.anything() })])
  expect(window.perkos.bots.create).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  expect(container.querySelector('[aria-label="Studio Mac"] .agent-card-name').textContent).toBe('Extra researcher')
  // The event stream can catch up without duplicating the newly returned agent.
  const bot = { id: 'new-agent', name: 'Extra researcher', role: 'Analyst', runtime: 'remote-model' }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{ studio: { bots: [bot], runtimes: [runtime] } }} onChat={() => {}} />))
  expect(container.querySelectorAll('.agent-card-name')).toHaveLength(1)
  await render()
  expect(container.querySelectorAll('.agent-card-name')).toHaveLength(0)
})

it('shows the remote refusal and keeps the draft for retry', async () => {
  await render()
  await click('Add an agent')
  await change('#bot-name', 'Keep this name')
  await change('#bot-instructions', 'Keep these instructions')
  call.mockRejectedValueOnce(new Error('Studio Mac refuses: agent limit reached.'))
  await click('Create agent')
  expect(container.querySelector('[role="alert"]').textContent).toBe('Studio Mac refuses: agent limit reached.')
  expect(container.querySelector('#bot-name').value).toBe('Keep this name')
  expect(container.querySelector('#bot-instructions').value).toBe('Keep these instructions')
  expect(button('Create agent').disabled).toBe(false)
  await click('Create agent')
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('shows the linked computer’s Codex catalog and its default', async () => {
  const local = { ...runtime, id: 'codex', models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' }
  let receive
  window.perkos.onEvent = listener => { receive = listener; return () => {} }
  call.mockResolvedValueOnce([{
    ...local,
    models: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    defaultModel: 'gpt-6.1-sol',
    modelCatalog: [
      { slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol on Studio', contextWindow: 500_000 },
      { slug: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol on Studio', contextWindow: 500_000 },
    ],
  }])
  await act(async () => root.render(<BotDialog computer={nodes[0]} runtimes={[local]} onClose={() => {}} onSaved={() => {}} />))
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect([...container.querySelector('#bot-model').options].map(option => [option.value, option.textContent])).toEqual([
    ['', 'Default (gpt-6.1-sol)'],
    ['gpt-6.1-sol', 'GPT-6.1-Sol on Studio'],
    ['gpt-6.2-sol', 'GPT-6.2-Sol on Studio'],
  ])
  await change('#bot-model', 'gpt-6.1-sol')
  await act(async () => receive({ type: 'node/event', nodeId: 'studio', event: { type: 'runtimes', runtimes: [local] } }))
  const select = container.querySelector('#bot-model')
  expect(select.options[0].textContent).toBe('Default (gpt-6.2-sol)')
  expect(select.selectedOptions[0].textContent).toBe("gpt-6.1-sol (not in this CLI's list)")
})

it('retains a saved Codex model that the CLI no longer lists', async () => {
  const codex = { ...runtime, id: 'codex', models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' }
  const bot = { id: 'existing', name: 'Builder', role: 'builder', runtime: 'codex', model: 'older-model', instructions: '', createdAt: 1 }
  window.perkos.bots.update = vi.fn().mockResolvedValue(bot)
  await act(async () => root.render(<BotDialog bot={bot} runtimes={[codex]} onClose={() => {}} onSaved={() => {}} />))
  const selected = container.querySelector('#bot-model').selectedOptions[0]
  expect(selected.value).toBe('older-model')
  expect(selected.textContent).toBe("older-model (not in this CLI's list)")
  await click('Save')
  expect(window.perkos.bots.update).toHaveBeenCalledWith('existing', expect.objectContaining({ model: 'older-model' }))
})

it('shows a runtime-list failure in the dialog and prevents saving without target runtimes', async () => {
  call.mockRejectedValueOnce(new Error('Studio Mac is no longer connected.'))
  await render()
  await click('Add an agent')
  await change('#bot-name', 'Waiting agent')
  expect(container.querySelector('[role="alert"]').textContent).toBe('Studio Mac is no longer connected.')
  expect(button('Create agent').disabled).toBe(true)
})

it('continues to create locally with the supplied runtimes when no computer is specified', async () => {
  const saved = vi.fn()
  await act(async () => root.render(<BotDialog runtimes={[runtime]} onClose={() => {}} onSaved={saved} />))
  await change('#bot-name', 'Local researcher')
  await click('Create agent')
  expect(window.perkos.bots.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Local researcher', runtime: runtime.id }))
  expect(call).not.toHaveBeenCalled()
  expect(saved).toHaveBeenCalledWith({ id: 'local' })
})
