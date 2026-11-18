// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { useNodeLoad } from '../src/renderer/src/nodes/useNodeLoad'
import { BotDialog } from '../src/renderer/src/BotDialog'
import { OnDevice } from '../src/renderer/src/remote/device'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null, avatarImage: () => undefined }))

const nodes = [
  { id: 'studio', name: 'Studio Mac', state: 'online', url: 'http://studio:3170', queued: [] },
  { id: 'laptop', name: 'Laptop', state: 'offline', url: 'http://laptop:3170', queued: [] },
]
const runtime = { id: 'remote-model', label: 'Studio model', where: 'Studio Mac', state: 'ready', models: ['studio-large'], defaultModel: 'studio-large' }
const existing = { id: 'builder', name: 'Builder', role: 'builder', runtime: runtime.id, model: 'studio-large', instructions: 'Build it.', createdAt: 1 }
const teams = {
  studio: { bots: [existing], runtimes: [runtime] },
  laptop: { bots: [{ ...existing, name: 'Laptop builder' }], runtimes: [] },
}
let root, container, call
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // These tests cover the list; the map has its own file.
  localStorage.setItem('perkos.nodes.mode', 'list')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  call = vi.fn(async (_id, method, args) => {
    if (method === 'runtimes.refresh') return
    if (method === 'runtimes.list') return [runtime]
    if (method === 'bots.create') return { id: 'new-agent', ...args[0], createdAt: 1 }
    if (method === 'bots.update') return { ...existing, ...args[1] }
    throw new Error(`Unexpected method ${method}`)
  })
  window.perkos = {
    runtimes: { refresh: vi.fn(async () => {}) },
    nodes: { self: vi.fn().mockResolvedValue({ name: 'Here' }), call },
    bots: { create: vi.fn().mockResolvedValue({ id: 'local' }), update: vi.fn() },
    onEvent: () => () => {},
  }
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete window.perkos })

const render = () => act(async () => root.render(<NodesView nodes={nodes} teams={{ studio: { bots: [], runtimes: [] } }} onChat={() => {}} />))
it('renders all load levels and dates the last sample of an offline computer', async () => {
  const at = Date.UTC(2026, 10, 17, 12)
  const makeLoad = (cpuBusy, memoryFreePercent) => {
    const latest = { at, cpuBusy, cores: 8, loadAverage: [12, 7, 3], memoryUsedBytes: 4 * 1024 ** 3, memoryFreePercent, work: { agents: 2, checks: 1, reviews: 3, merges: 1, queued: 4 } }
    return { latest, series: [{ ...latest, at: at - 2000, cpuBusy: 35 }, latest] }
  }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={{
    local: makeLoad(59, 45),
    linked: { studio: makeLoad(60, 15), laptop: makeLoad(85.1, 40) },
  }} onChat={() => {}} />))
  const [local, studio, laptop] = container.querySelectorAll('.node-load')
  expect(local.textContent).toContain('Room for work')
  expect(studio.textContent).toContain('Busy')
  expect(studio.textContent).toContain('1.50 load per core')
  expect(studio.textContent).toContain('4 queued')
  expect(studio.querySelector('meter[aria-label="Memory"]').value).toBe(85)
  expect(studio.querySelectorAll('svg polyline')).toHaveLength(2)
  expect(laptop.textContent).toContain('Full')
  expect(laptop.dataset.offline).toBe('true')
  expect(laptop.querySelector('time').dateTime).toBe(new Date(at).toISOString())
})

it('subscribes only while Nodes is open and keeps the last offline sample on return', async () => {
  const listeners = new Set()
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const watchLoad = window.perkos.nodes.watchLoad = vi.fn().mockResolvedValue(undefined)
  const at = Date.UTC(2026, 10, 17, 12)
  const latest = { at, cpuBusy: 32, cores: 8, loadAverage: [1, 1, 1], memoryUsedBytes: 0, memoryFreePercent: 78, work: { agents: 1, checks: 0, reviews: 0, merges: 0, queued: 0 } }
  function Page({ open, computers }) {
    const loads = useNodeLoad(open)
    return open ? <NodesView nodes={computers} teams={{}} loads={loads} onChat={() => {}} /> : null
  }
  const show = (open, computers = nodes) => act(async () => root.render(<Page open={open} computers={computers} />))
  await show(false)
  expect(watchLoad).not.toHaveBeenCalled()
  await show(true)
  expect(watchLoad).toHaveBeenLastCalledWith(true)
  await act(async () => {
    for (const receive of listeners) receive({ type: 'nodes/load', local: { latest: null, series: [] }, linked: { studio: { latest, series: [latest] } } })
  })
  expect(container.querySelector('[aria-label="Studio Mac"] .node-load').textContent).toContain('32%')
  await show(false)
  expect(watchLoad).toHaveBeenLastCalledWith(false)
  expect(listeners.size).toBe(0)
  await show(true, [{ ...nodes[0], state: 'offline' }])
  const panel = container.querySelector('[aria-label="Studio Mac"] .node-load')
  expect(panel.textContent).toContain('32%')
  expect(panel.querySelector('time').dateTime).toBe(new Date(at).toISOString())
})

it('renders Nodes without a load panel or error when the load monitor is unavailable', async () => {
  window.perkos.nodes.watchLoad = vi.fn().mockResolvedValue(false)
  function Page() {
    const loads = useNodeLoad(true)
    return <NodesView nodes={nodes} teams={teams} loads={loads} onChat={() => {}} />
  }
  await act(async () => root.render(<Page />))
  expect(window.perkos.nodes.watchLoad).toHaveBeenCalledWith(true)
  expect(container.querySelector('h1').textContent).toBe('Nodes')
  expect(container.textContent).toContain('Builder')
  expect(container.querySelector('.node-load, [role="alert"]')).toBeNull()
})

const renderAgents = (computers = nodes, current = teams, onDevice = false) => act(async () => root.render(
  <OnDevice.Provider value={onDevice}><NodesView nodes={computers} teams={current} onChat={() => {}} /></OnDevice.Provider>,
))
const button = text => [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const addAgent = computer => act(async () => {
  const section = container.querySelector(`[aria-label="${computer}"]`)
  const add = [...section.querySelectorAll('button')].find(item => item.textContent === 'Add an agent')
  add.click()
})
const change = async (selector, value) => {
  const field = container.querySelector(selector)
  const prototype = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

it('opens the shared creation dialog for this computer and saves locally', async () => {
  await act(async () => root.render(<NodesView nodes={[]} teams={{}}
    local={{ id: 'here', name: 'Here', bots: [], runtimes: [runtime] }} onChat={() => {}} />))
  await addAgent('This computer')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('New agent')
  await change('#bot-name', 'Local builder')
  await click('Create agent')
  expect(window.perkos.bots.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Local builder', runtime: runtime.id }))
  expect(call).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('counts the activity shown on each computer’s cards and omits offline totals', async () => {
  const work = [
    { agentId: existing.id, state: 'working', phase: 'review', taskLabel: 'TASK-7', activity: 'Thinking' },
    { agentId: existing.id, state: 'queued', taskLabel: 'TASK-8' },
    { agentId: existing.id, state: 'queued', taskLabel: 'TASK-9' },
    { agentId: 'checker', state: 'working', phase: 'checks', taskLabel: 'TASK-10' },
  ]
  const snapshot = { work, loads: [], live: new Set() }
  const studio = { ...teams.studio, bots: [existing, { ...existing, id: 'checker' }, { ...existing, id: 'idle' }] }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{ ...teams, studio }}
    local={{ id: 'here', name: 'Here', bots: [existing], runtimes: [runtime],
      activity: { ...snapshot, work: [{ agentId: existing.id, state: 'working', taskLabel: 'TASK-6' }] } }}
    activity={{ studio: snapshot, laptop: snapshot }} onChat={() => {}} />))
  const online = container.querySelector('[aria-label="Studio Mac"]')
  const here = container.querySelector('[aria-label="This computer"]')
  const offline = container.querySelector('[aria-label="Laptop"]')
  expect([...online.querySelectorAll('.agent-card-doing')].map(card => card.textContent)).toEqual([
    'Reviewing TASK-7 · +2 queued', 'Checks for TASK-10', 'Free',
  ])
  expect(online.querySelector('header').textContent).toContain('1 working · 1 reviewing · 1 free')
  expect(here.querySelector('.agent-card-doing').textContent).toBe('Working on TASK-6')
  expect(here.querySelector('header').textContent).toContain('1 working · 0 reviewing · 0 free')
  expect(offline.querySelector('header').textContent).not.toContain('reviewing')
})

it('offers creation on each linked computer, disabling it offline with an explanation', async () => {
  await render()
  const online = container.querySelector('[aria-label="Studio Mac"]')
  const offline = container.querySelector('[aria-label="Laptop"]')
  expect([...online.querySelectorAll('button')].find(item => item.textContent === 'Add an agent').disabled).toBe(false)
  const disabled = [...offline.querySelectorAll('button')].find(item => item.textContent === 'Add an agent')
  expect(disabled.disabled).toBe(true)
  expect(container.querySelector(`[id="${disabled.getAttribute('aria-describedby')}"]`).textContent).toBe('Connect Laptop to add an agent.')
})

it('offers editing on online linked agent cards and explains when editing is offline', async () => {
  await renderAgents()
  const [online, offline] = container.querySelectorAll('.agent-card')
  const edit = card => [...card.querySelectorAll('button')].find(item => item.textContent === 'Edit')
  expect(edit(online).disabled).toBe(false)
  expect(edit(offline).disabled).toBe(true)
  expect(document.getElementById(edit(offline).getAttribute('aria-describedby')).textContent).toBe('Connect Laptop to edit its agents.')
  expect(container.querySelector('.computer .agent-card')).toBe(online)
  expect(container.querySelector('.computer').querySelector('.agent-card')).toBeNull()
  await renderAgents(nodes, teams, true)
  expect(button('Edit')).toBeUndefined()
})

it('edits with the target runtime and catalog, sends only changed fields and replaces the card', async () => {
  await renderAgents()
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ ...runtime, models: ['studio-large', 'studio-newest'] }])
  await click('Edit')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('Edit Builder on Studio Mac')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.refresh')
  expect([...container.querySelector('#bot-runtime').options].map(item => item.value)).toEqual([runtime.id])
  expect([...container.querySelector('#bot-model').options].map(item => item.value)).toEqual(['', 'studio-large', 'studio-newest'])
  expect(container.querySelector('#bot-model').value).toBe('studio-large')
  await change('#bot-name', 'Updated builder')
  await change('#bot-model', 'studio-newest')
  await click('Save')
  expect(call).toHaveBeenCalledWith('studio', 'bots.update', [existing.id, { name: 'Updated builder', model: 'studio-newest' }])
  expect(window.perkos.bots.update).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  const names = () => [...container.querySelectorAll('.agent-card-name')].map(card => card.textContent)
  expect(names()).toEqual(['Updated builder', 'Laptop builder'])
  await renderAgents(nodes, { ...teams, studio: { ...teams.studio, bots: [{ ...existing, name: 'Latest from Studio' }] } })
  expect(names()).toEqual(['Latest from Studio', 'Laptop builder'])
})

it.each(['Studio Mac went offline.', 'Studio Mac refused the update.'])('keeps remote edits when saving fails: %s', async message => {
  await renderAgents()
  await click('Edit')
  await change('#bot-instructions', 'Keep this edit.')
  call.mockRejectedValueOnce(new Error(message))
  if (message.includes('offline')) await renderAgents(nodes.map(node => ({ ...node, state: 'offline' })))
  await click('Save')
  expect(container.querySelector('[role="dialog"] [role="alert"]').textContent).toBe(message)
  expect(container.querySelector('#bot-instructions').value).toBe('Keep this edit.')
  expect(button('Save').disabled).toBe(false)
})

it('offers the target computer runtimes, sends the typed fields there, and shows its agent immediately', async () => {
  await render()
  await addAgent('Studio Mac')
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
  await addAgent('Studio Mac')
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

it('edits with the linked computer’s Codex catalog and its default', async () => {
  const local = { ...runtime, id: 'codex', models: ['local-only'], defaultModel: 'local-only' }
  const remote = { ...local, models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' }
  let receive
  window.perkos.onEvent = listener => { receive = listener; return () => {} }
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{
    ...local,
    models: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    defaultModel: 'gpt-6.1-sol',
    modelCatalog: [
      { slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol on Studio', contextWindow: 500_000 },
      { slug: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol on Studio', contextWindow: 500_000 },
    ],
  }])
  await act(async () => root.render(<BotDialog bot={{ ...existing, runtime: 'codex', model: 'gpt-6.2-sol' }} computer={nodes[0]} runtimes={[local, { ...local, id: 'local-runtime' }]} onClose={() => {}} onSaved={() => {}} />))
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect([...container.querySelector('#bot-runtime').options].map(option => option.value)).toEqual(['codex'])
  expect([...container.querySelector('#bot-model').options].map(option => [option.value, option.textContent])).toEqual([
    ['', 'Default (gpt-6.1-sol)'],
    ['gpt-6.1-sol', 'GPT-6.1-Sol on Studio'],
    ['gpt-6.2-sol', 'GPT-6.2-Sol on Studio'],
  ])
  await change('#bot-model', 'gpt-6.1-sol')
  await act(async () => receive({ type: 'node/event', nodeId: 'studio', event: { type: 'runtimes', runtimes: [remote] } }))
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
  const invoke = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'runtimes.list'
    ? Promise.reject(new Error('Studio Mac is no longer connected.'))
    : invoke(id, method, args))
  await render()
  await addAgent('Studio Mac')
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
  expect(window.perkos.runtimes.refresh).toHaveBeenCalledOnce()
  expect(saved).toHaveBeenCalledWith({ id: 'local' })
})

it('an idle Mac with normal memory reads Room for work', async () => {
  const latest = { at: Date.now(), cpuBusy: 7, cores: 8, loadAverage: [1, 1, 1], memoryUsedBytes: 42, memoryFreePercent: 58, work: { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 } }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={{ linked: { studio: { latest, series: [latest] } } }} onChat={() => {}} />))
  expect(container.querySelector('[aria-label="Studio Mac"] .node-load').textContent).toContain('Room for work')
})

it('offers advertised effort levels from the linked computer and saves its own setting', async () => {
  const remote = { ...runtime, id: 'codex', defaultModel: 'thinking', models: ['thinking', 'plain'],
    modelCatalog: [{ slug: 'thinking', displayName: 'Thinking', contextWindow: 1000, effortLevels: ['low', 'high'] },
      { slug: 'plain', displayName: 'Plain', contextWindow: 1000 }] }
  call.mockImplementation(async (_id, method, args) => {
    if (method === 'runtimes.refresh') return
    if (method === 'runtimes.list') return [remote]
    return { id: 'new', ...args[0] }
  })
  await act(async () => root.render(<BotDialog computer={nodes[0]} runtimes={[]} onClose={() => {}} onSaved={() => {}} />))
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.refresh')
  await change('#bot-name', 'Thinker')
  expect([...container.querySelector('#bot-effort').options].map(each => each.value)).toEqual(['', 'low', 'high'])
  await change('#bot-effort', 'high')
  await click('Create agent')
  expect(call).toHaveBeenCalledWith('studio', 'bots.create', [expect.objectContaining({ effort: 'high' })])
  await change('#bot-model', 'plain')
  expect(container.querySelector('#bot-effort')).toBeNull()
})


it('shows a command denial on the agent row and clears it after a command runs', async () => {
  const view = commandDeniedUntil => <NodesView nodes={nodes} teams={{ studio: { bots: [{ ...existing, commandDeniedUntil }], runtimes: [runtime] } }} onChat={() => {}} />
  localStorage.setItem('perkos.nodes.mode', 'list')
  await act(async () => root.render(view({ p: Date.now() + 60_000 })))
  const card = [...container.querySelectorAll('.computer-agent')].find(card => card.textContent.includes('Builder'))
  expect(card?.textContent).toContain('Cannot run commands')
  await act(async () => root.render(view(undefined)))
  expect(card?.textContent).not.toContain('Cannot run commands')
})
