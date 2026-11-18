// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { NetworkMap } from '../src/renderer/src/nodes/NetworkMap'
import { networkModel } from '../src/renderer/src/nodes/networkModel'
import { OnDevice } from '../src/renderer/src/remote/device'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null, avatarImage: () => undefined }))

const runtime = { id: 'codex', label: 'Codex', where: '', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [] }
const agent = (id, name, extra = {}) => ({ id, name, role: 'builder', runtime: 'codex', model: '', instructions: '', createdAt: 0, ...extra })
const nodes = [
  { id: 'studio', name: 'Mac Studio', state: 'online', url: 'http://100.64.0.2:3170', queued: [], linkedAt: 0 },
  { id: 'mini', name: 'Mac mini', state: 'offline', url: 'http://mini:3170', queued: [], linkedAt: 0, lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime() },
]
const teams = {
  studio: { bots: [agent('s1', 'Codex 1')], runtimes: [runtime] },
  mini: { bots: [agent('m1', 'Scout')], runtimes: [runtime] },
}
const local = { id: 'here', name: 'MacBook Pro', bots: [agent('l1', 'Builder', { orgId: 'other' })], runtimes: [runtime], activity: { loads: [], work: [{ agentId: 'l1', projectId: 'p', taskId: 't', state: 'working', text: '' }], live: new Set() } }
let root, container, call, slots
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  call = vi.fn(async (id, method) => {
    if (method === 'checks.slots') return { setting: 'auto', slots: 3, cores: 24, workers: 2 }
    if (method === 'runtimes.list') return [runtime]
    throw new Error(`Unexpected ${method} on ${id}`)
  })
  slots = vi.fn().mockResolvedValue({ setting: 'auto', slots: 2, cores: 12, workers: 2 })
  window.perkos = { nodes: { self: vi.fn().mockResolvedValue({ name: 'MacBook Pro' }), call }, checks: { slots }, onEvent: () => () => {} }
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete window.perkos })

const render = (props = {}, onDevice = false) => act(async () => root.render(
  <OnDevice.Provider value={onDevice}><NodesView nodes={nodes} teams={teams} local={local} projects={[]} onChat={() => {}} {...props} /></OnDevice.Provider>,
))
const radio = name => [...container.querySelectorAll('[role="radio"]')].find(item => item.textContent === name)
const panel = () => container.querySelector('.netmap-panel')
const buttonIn = (element, label) => [...element.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === label || item.textContent.trim() === label)

it('opens on the map when a computer is linked, on the list otherwise, and remembers the choice', async () => {
  await render()
  expect(radio('Map').getAttribute('aria-checked')).toBe('true')
  expect(container.querySelector('.netmap')).not.toBeNull()
  await act(async () => radio('List').click())
  expect(container.querySelector('.netmap')).toBeNull()
  expect(localStorage.getItem('perkos.nodes.mode')).toBe('list')
  localStorage.clear()
  await act(async () => root.render(<NodesView nodes={[]} teams={{}} onChat={() => {}} />))
  expect(radio('List').getAttribute('aria-checked')).toBe('true')
  expect(radio('Map')).toBeDefined()
})

it('renders without storage', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
  await render()
  expect(container.querySelector('.netmap')).not.toBeNull()
  expect(radio('7 days').getAttribute('aria-checked')).toBe('true')
  await act(async () => radio('Today').click())
  expect(radio('Today').getAttribute('aria-checked')).toBe('true')
  await act(async () => radio('List').click())
  expect(container.querySelector('.netmap')).toBeNull()
})

it('remembers the stats range on reopening the map and shows network totals', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 18, 14, 32).getTime())
  const facts = (nodeId, range) => ({
    nodeId, nodeName: nodeId, ...range, projects: [], agents: [],
    tasks: [{ taskId: 't', ownerNode: 'here', status: 'Done' }],
    reviews: [{ id: 'r', taskId: 't', projectId: 'p', nodeId: 'studio', agentId: 's1', state: 'approved', createdAt: range.to, finishedAt: range.to }],
    steps: nodeId === 'here' ? ['task.done', 'merge.merged'].map(step => ({ step, at: range.to, taskId: 't', projectId: 'p', app: true })) : [],
  })
  window.perkos.stats = { get: vi.fn(async range => facts('here', range)) }
  const otherCall = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'stats.get' ? Promise.resolve(facts(id, args[0])) : otherCall(id, method))
  await render()
  expect(radio('7 days').getAttribute('aria-checked')).toBe('true')
  expect([...container.querySelectorAll('.netmap-totals span')].map(item => item.textContent)).toEqual([
    '1 task done', '1 review across computers', '1 merged into main', '1/3 working now',
  ])
  expect(container.querySelector('.netmap-stats-status').textContent).toContain('Mac mini · Numbers not available')
  await act(async () => radio('30 days').click())
  await act(async () => radio('List').click())
  await act(async () => radio('Map').click())
  expect(radio('30 days').getAttribute('aria-checked')).toBe('true')
  await render({ nodes: [{ ...nodes[0], state: 'offline' }, nodes[1]] })
  expect(container.querySelector('.netmap-stats-status').textContent).toContain('Mac Studio · saved 14:32')
})

it('reads check slots here and on online computers only, and leaves out a failed read', async () => {
  call.mockImplementation(async (id, method) => {
    if (method === 'checks.slots') throw new Error('Not allowed')
    if (method === 'stats.get') throw new Error('Stats unavailable')
    return []
  })
  await render()
  expect(slots).toHaveBeenCalledTimes(1)
  expect(call.mock.calls.filter(([, method]) => method === 'checks.slots').map(([id]) => id)).toEqual(['studio'])
  expect(panel().textContent).toContain('12 cores')
  expect(panel().textContent).toContain('2 check slots')
  await act(async () => container.querySelector('input[value="studio"]').click())
  expect(panel().textContent).not.toContain('cores')
  // Back online: read again.
  await render({ nodes: [nodes[0], { ...nodes[1], state: 'online' }] })
  expect(call.mock.calls.filter(([, method]) => method === 'checks.slots').map(([id]) => id)).toEqual(['studio', 'mini'])
})

it('shows this computer first, then the one chosen in the radio group', async () => {
  await render()
  const radios = [...container.querySelectorAll('.netmap-computers input[type="radio"]')]
  expect(radios.map(item => item.value)).toEqual(['here', 'studio', 'mini'])
  expect(radios[0].checked).toBe(true)
  expect(panel().getAttribute('aria-label')).toBe('MacBook Pro')
  expect(panel().textContent).toContain('This computer')
  expect(container.querySelector('.netmap-total').textContent).toBe('3 agents on 3 computers · 1 working now')
  await act(async () => radios[1].click())
  expect(panel().getAttribute('aria-label')).toBe('Mac Studio')
  expect(panel().textContent).toContain('Connected now · 100.64.0.2:3170')
  expect(container.querySelector('.netmap-card[data-selected="true"] .netmap-sub').textContent).toBe('Connected now · 24 cores')
})

it('chats and edits here in the agent\'s own business, edits online linked computers, and never edits offline or from a device', async () => {
  const onChat = vi.fn()
  const onEditLocal = vi.fn()
  await render({ onChat, onEditLocal })
  await act(async () => buttonIn(panel(), 'Chat with Builder').click())
  expect(onChat).toHaveBeenCalledWith(undefined, 'l1')
  await act(async () => buttonIn(panel(), 'Edit Builder').click())
  expect(onEditLocal).toHaveBeenCalledWith(local.bots[0])
  expect(panel().querySelector('.netmap-doing').dataset.state).toBe('working')

  await act(async () => container.querySelector('input[value="studio"]').click())
  await act(async () => buttonIn(panel(), 'Chat with Codex 1').click())
  expect(onChat).toHaveBeenLastCalledWith('studio', 's1')
  await act(async () => buttonIn(panel(), 'Edit Codex 1').click())
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('Edit Codex 1 on Mac Studio')

  await render({ onChat, onEditLocal })
  await act(async () => container.querySelector('input[value="mini"]').click())
  expect(panel().textContent).toContain('Offline since 14:32')
  expect(buttonIn(panel(), 'Edit Scout')).toBeUndefined()

  await render({ onChat, onEditLocal }, true)
  await act(async () => container.querySelector('input[value="here"]').click())
  expect(buttonIn(panel(), 'Edit Builder')).toBeUndefined()
  expect(buttonIn(panel(), 'Chat with Builder')).toBeDefined()
})

it('draws lines, tethers for working agents and the merger mark from props alone', async () => {
  window.perkos = undefined
  const model = networkModel({
    local,
    nodes,
    teams,
    activity: {},
    projects: [{ id: 'p', orgId: 'o', name: 'p', goal: '', merger: { nodeId: 'studio', agentId: 's1', name: 'Codex 1' } }],
    slots: {},
  })
  await act(async () => root.render(<NetworkMap model={model} selectedId="here" onSelect={() => {}} updatedAt={new Date(2026, 10, 17, 9, 5).getTime()} />))
  expect(container.querySelectorAll('.netmap-link')).toHaveLength(2)
  expect(container.querySelector('.netmap-link[data-offline="true"]')).not.toBeNull()
  expect(container.querySelectorAll('.netmap-tether')).toHaveLength(1)
  expect(container.querySelector('.netmap-halo')).not.toBeNull()
  expect(container.querySelector('.netmap-card[data-merger="true"]').textContent).toContain('MERGER')
  expect(container.querySelector('.netmap-live').textContent).toBe('Live · updated 09:05')
  // No colour attributes: the classes set every stroke and fill.
  expect(container.querySelector('svg [stroke], svg [fill]')).toBeNull()
  expect(container.querySelector('.netmap-card[data-selected="true"] .netmap-counts').textContent).toBe('1 working · 0 reviewing · 0 free')
  expect(container.querySelector('.netmap-card[data-online="false"] .netmap-counts')).toBeNull()
  expect(container.querySelector('.netmap-agent[aria-label^="Scout"]').dataset.state).toBe('offline')
})
