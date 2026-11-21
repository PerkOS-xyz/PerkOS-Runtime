// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { installNodesMapShotApi, ShotNodesMap } from '../src/renderer/src/ShotNodesMap'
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

it('renders the map shot with work tracks and numbers for all four computers', async () => {
  installNodesMapShotApi()
  await act(async () => root.render(<StrictMode><ShotNodesMap /></StrictMode>))
  expect(container.querySelector('[data-shot-ready]')).not.toBeNull()
  const builder = panel().querySelector('[data-bot="l1"]')
  expect(builder.querySelector('.netmap-row-name').textContent).toContain('Builder')
  expect(builder.textContent).toContain('Cannot run commands')

  const titles = kind => [...container.querySelectorAll(`[data-kind="${kind}"] .netmap-track-chip title`)].map(title => title.textContent)
  expect(titles('review')).toContain('MacBook Pro → Mac Studio: 1 · Mac Studio → MacBook Pro: 1')
  expect(titles('merge')).toContain('MacBook Pro → Mac Studio: 1 by the app · 1 by hand')
  const cards = [...container.querySelectorAll('.netmap-card')]
  expect(cards).toHaveLength(4)
  const numbers = id => cards.find(card => card.querySelector('input').value === id).querySelector('.netmap-card-numbers').textContent
  expect(numbers('laptop')).toContain('2 Done')
  expect(numbers('studio')).toContain('2 Merged')
  expect(numbers('mini')).toContain('1 Done')
  expect(numbers('box')).toContain('1 Done')
  expect(container.querySelectorAll('.netmap-card[data-online="false"]')).toHaveLength(1)
  expect(panel().textContent).toContain('v0.1.1234 · 2 builds behind')
  expect(container.querySelector('.netmap-range-tiles').textContent).toContain('Typical build')
  expect(container.querySelector('.netmap-explainer h2').textContent).toBe('How work moves')
  const active = container.querySelector('.netmap-live-work').textContent
  expect(active).toContain('Queued for review TASK-216')
  expect(active).toContain('Reviewing TASK-217')
  expect(active).toContain('Merging TASK-218')

  const studio = container.querySelector('.netmap-card input[value="studio"]')
  await act(async () => studio.click())
  expect(panel().textContent).toContain('v0.1.1236 · Up to date')
})

it('updates the desktop capture fixture to one, three, and four computers', async () => {
  installNodesMapShotApi()
  await act(async () => root.render(<ShotNodesMap />))
  for (const count of [1, 3, 4]) {
    await act(async () => window.dispatchEvent(new CustomEvent('shot:map-computers', { detail: count })))
    expect(container.querySelectorAll('.netmap-card')).toHaveLength(count)
    expect(panel().querySelector('[data-bot="l1"]')).not.toBeNull()
  }
})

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

it('shows the selected range, live work, and directional breakdowns from the same facts as the cards', async () => {
  const empty = (nodeId, range) => ({ nodeId, ...range, projects: [], agents: [], tasks: [], reviews: [], steps: [] })
  window.perkos.stats = { get: async range => ({
    ...empty('here', range),
    tasks: ['t', 'u', 'v'].map(taskId => ({ taskId, ownerNode: 'here', code: `TASK-${taskId}` })),
    steps: [
      { step: 'task.started', at: range.to - 120_000, taskId: 't', projectId: 'p', agentId: 'l1' },
      { step: 'task.run_finished', at: range.to, ms: 120_000, taskId: 't', projectId: 'p', agentId: 'l1' },
      { step: 'task.done', at: range.to, taskId: 't', projectId: 'p', agentId: 'l1' },
    ],
  }) }
  const otherCall = call.getMockImplementation()
  call.mockImplementation((id, method, args) => {
    if (method !== 'stats.get') return otherCall(id, method)
    const [range] = args
    return Promise.resolve({
      ...empty(id, range),
      reviews: ['approved', 'queued', 'reviewing'].map((state, index) => ({
        id: `r${index}`, state, nodeId: id, taskId: ['t', 'u', 'v'][index], projectId: 'p', agentId: 's1', createdAt: range.to,
        ...(state === 'approved' ? { finishedAt: range.to } : {}),
      })),
      steps: [
        { step: 'merge.merged', at: range.to, taskId: 't', projectId: 'p', app: true },
        { step: 'merge.merged', at: range.to, taskId: 'u', projectId: 'p', app: false },
        { step: 'merge.merging', at: range.to, taskId: 'v', projectId: 'p' },
      ],
    })
  })
  await render({ projects: [{ id: 'p', merger: { nodeId: 'studio', agentId: 's1' } }] })
  const input = id => container.querySelector(`input[value="${id}"]`)
  const values = id => [...input(id).parentElement.querySelectorAll('.netmap-card-numbers > span')].map(item => item.textContent)
  expect(values('here')).toEqual(['1 Done', '0 Reviewed', '100% First pass'])
  expect(values('studio')).toEqual(['0 Done', '1 Reviewed', '2 Merged'])
  expect(values('mini')).toEqual(['— Done', '— Reviewed', '— First pass'])
  expect(input('here').getAttribute('aria-label')).toBe('MacBook Pro, This computer, 1 working · 0 reviewing · 0 free, Done 1, Reviewed 0, First pass 100%')
  expect(input('studio').getAttribute('aria-label')).toMatch(/Mac Studio, Merger, .*Reviewed 1, Merged 2/)
  expect(input('mini').getAttribute('aria-label')).toContain('Done unavailable')
  const tiles = () => Object.fromEntries([...panel().querySelectorAll('.netmap-range-tiles > div')].map(item =>
    [item.querySelector('dt').textContent, item.querySelector('dd').textContent]))
  expect(tiles()).toMatchObject({ Done: '1', Reviewed: '0', 'First pass': '100%', 'Typical build': '2 min', 'Typical review wait': '—' })
  const bars = label => panel().querySelector(`[aria-label="${label}"]`)
  expect(bars('Reviews received from').textContent).toBe('Mac Studio1')
  expect(bars('Merged into main by').textContent).toContain('Mac Studio21 by the app · 1 by hand')
  expect(bars('Merged into main by').querySelector('i').style.width).toBe('100%')
  expect(panel().querySelector('.netmap-merger-stats')).toBeNull()
  expect(panel().querySelector('.netmap-live-work').textContent).toContain('Queued for review TASK-u · Mac Studio for MacBook Pro')
  expect(panel().querySelector('.netmap-live-work').textContent).toContain('Reviewing TASK-v')
  expect(panel().querySelector('.netmap-live-work').textContent).toContain('Merging TASK-v · MacBook Pro → Mac Studio')
  const summary = '1 done · 0 reviewed · 0 sent back · 100% first pass · 2 min busy'
  expect(panel().querySelector('.netmap-agent-numbers').textContent).toBe(summary)
  expect(container.querySelector('.netmap-agent[aria-label^="Builder"]').title).toContain(summary)
  expect(container.querySelector('.netmap-explainer h2').textContent).toBe('How work moves')
  expect(container.querySelector('.netmap-explainer').textContent).toMatch(/reviews across computers.*merger.*Pulses.*offline/)
  const table = container.querySelector('.netmap-sr table')
  expect(table.caption.textContent).toBe('Work between computer pairs')
  expect([...table.tBodies[0].rows].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
    ['Mac Studio', 'MacBook Pro', 'Reviews given', '1'],
    ['MacBook Pro', 'Mac Studio', 'Merges', '1 by the app · 1 by hand'],
    ['Mac Studio', 'MacBook Pro', 'Queued for review', 'TASK-u'],
    ['Mac Studio', 'MacBook Pro', 'Reviewing', 'TASK-v'],
    ['MacBook Pro', 'Mac Studio', 'Merging', 'TASK-v'],
  ])
  await act(async () => input('studio').click())
  expect(bars('Reviews given to').textContent).toBe('MacBook Pro1')
  expect(panel().querySelector('.netmap-merger-stats h4').textContent).toBe('Merger · 2 merged into main')
  expect(bars('Merges by builder computer').textContent).toContain('MacBook Pro21 by the app · 1 by hand')
  await act(async () => radio('Today').click())
  expect(panel().querySelector('.netmap-range h3').textContent).toBe('Today')
})

it('distinguishes pending answers, empty facts, and unavailable numbers', async () => {
  let answer
  window.perkos.stats = { get: vi.fn(range => {
    if ('todayFrom' in range) return Promise.resolve(undefined)
    return new Promise(resolve => {
      answer = () => resolve({ nodeId: 'here', ...range, projects: [], agents: [], tasks: [], reviews: [], steps: [] })
    })
  }) }
  await render()
  expect(panel().querySelector('[role="status"]').textContent).toBe('Loading numbers…')
  expect(panel().querySelector('.netmap-range-tiles')).toBeNull()
  await act(async () => answer())
  expect(panel().textContent).toContain('No work between computers in this range.')
  expect(panel().textContent).toContain('No reviews or merges in progress.')
  expect(panel().querySelector('.netmap-range-tiles dd').textContent).toBe('0')
  expect(container.querySelector('.netmap-sr table')).toBeNull()
  await act(async () => container.querySelector('input[value="studio"]').click())
  expect(panel().querySelector('[role="status"]').textContent).toBe('Numbers not available')
  expect(panel().querySelector('.netmap-range-tiles')).toBeNull()
})

it('centers the graph as the frame and computer count change and preserves scaling in a tight frame', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1100)
  let resize
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resize = callback }
    observe() {}
    disconnect() {}
  })
  const four = [...nodes, { ...nodes[0], id: 'box', name: 'Box' }]
  const stage = () => container.querySelector('.netmap-stage').style
  const draw = linked => act(async () => root.render(
    <NetworkMap model={networkModel({ local, nodes: linked, teams, activity: {}, projects: [], slots: {} })}
      selectedId="here" onSelect={() => {}} />,
  ))
  for (const linked of [four, nodes, []]) {
    await draw(linked)
    expect(container.querySelectorAll('.netmap-card')).toHaveLength(linked.length + 1)
    for (const frameWidth of [1100, 1550, 1930]) {
      width.mockReturnValue(frameWidth)
      await act(async () => resize())
      const graphWidth = parseFloat(stage().width)
      expect(graphWidth).toBeLessThan(frameWidth)
      const left = parseFloat(stage().left)
      expect(left).toBeCloseTo(frameWidth - graphWidth - left)
      expect(stage().transform).toBe('scale(1)')
    }
  }
  await draw(four)
  width.mockReturnValue(480)
  await act(async () => resize())
  expect(stage().left).toBe('0px')
  expect(Number(stage().transform.match(/^scale\((.+)\)$/)?.[1])).toBeCloseTo(480 / parseFloat(stage().width), 5)
})

it('stacks the computer rings at phone widths with the cards and agents still selectable', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(340)
  await render()
  expect(container.querySelector('.netmap-frame').dataset.phone).toBe('true')
  const cards = [...container.querySelectorAll('.netmap-card')]
  expect(new Set(cards.map(card => card.style.left)).size).toBe(1)
  expect(cards.map(card => parseFloat(card.style.top))).toEqual(cards.map(card => parseFloat(card.style.top)).sort((a, b) => a - b))
  expect(container.querySelectorAll('.netmap-agent')).toHaveLength(3)
  await act(async () => container.querySelector('.netmap-agent[aria-label^="Codex 1"]').click())
  expect(panel().getAttribute('aria-label')).toBe('Mac Studio')
  expect(panel().querySelector('[data-picked="true"]').dataset.bot).toBe('s1')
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

it('draws directional review totals and separated merge tracks from saved facts', async () => {
  const linked = [...nodes, { ...nodes[0], id: 'other', name: 'Other' }, { ...nodes[0], id: 'unused', name: 'Unused' }]
  const buildModel = currentNodes => networkModel({
    local, nodes: currentNodes, activity: {}, slots: {},
    teams: { ...teams, studio: { ...teams.studio, bots: [agent('s1', 'Reviewer', { role: 'reviewer' })] } },
    projects: [{ id: 'p', merger: { nodeId: 'studio', agentId: 's1', name: 'Reviewer' } }],
  })
  const draw = (selectedId, currentNodes = linked) => act(async () => root.render(
    <NetworkMap model={buildModel(currentNodes)} nodes={currentNodes} selectedId={selectedId} onSelect={() => {}} />,
  ))
  const facts = (nodeId, range) => ({ nodeId, ...range, projects: [], agents: [], tasks: [], reviews: [], steps: [] })
  const review = (range, id, taskId, nodeId, state = 'approved') =>
    ({ id, taskId, nodeId, state, projectId: 'p', agentId: 's1', createdAt: range.to, finishedAt: range.to })
  window.perkos.stats = { get: async range => ({
    ...facts('here', range),
    tasks: [
      { taskId: 't', ownerNode: 'here', code: 'TASK-1' },
      { taskId: 'u', ownerNode: 'studio' },
      { taskId: 'v', ownerNode: 'mini', code: 'TASK-3' },
      { taskId: 'w', ownerNode: 'here' },
    ],
    reviews: [
      review(range, 'light1', 't', 'studio'), review(range, 'light2', 'u', 'here'),
      ...Array.from({ length: 4 }, (_, index) => review(range, `heavy${index}`, 't', 'other')),
      review(range, 'live', 'v', 'other', 'reviewing'),
    ],
    steps: [{ step: 'merge.merged', at: range.to, taskId: 't', projectId: 'p', app: true },
      { step: 'merge.merging', at: range.to, taskId: 'w', projectId: 'p' }],
  }) }
  const otherCall = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'stats.get' ? Promise.resolve(facts(id, args[0])) : otherCall(id, method))
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const style = document.createElement('style')
  style.textContent = css.slice(css.indexOf('.netmap .netmap-pair'), css.indexOf('.netmap-computers {'))
  await draw('unused')
  container.append(style)
  const pair = container.querySelector('.netmap-pair[data-from="here"][data-to="studio"]')
  const reviewTrack = pair.querySelector('[data-kind="review"]')
  const mergeTrack = pair.querySelector('[data-kind="merge"]')
  const line = track => track.querySelector('.netmap-track-line')
  const chip = track => track.querySelector('.netmap-track-chip')
  expect(Number(line(reviewTrack).getAttribute('stroke-width'))).toBeCloseTo(3.7)
  expect(Number(container.querySelector('[data-to="other"] .netmap-track-line').getAttribute('stroke-width'))).toBeCloseTo(5.8)
  expect(chip(reviewTrack).querySelector('text').textContent).toBe('2 reviews')
  expect(chip(reviewTrack).querySelector('title').textContent).toBe('MacBook Pro → Mac Studio: 1 · Mac Studio → MacBook Pro: 1')
  expect(chip(mergeTrack).querySelector('text').textContent).toBe('1 merge')
  expect(chip(mergeTrack).querySelector('title').textContent).toBe('MacBook Pro → Mac Studio: 1 by the app · 0 by hand')
  expect(chip(reviewTrack).getAttribute('transform')).not.toBe(chip(mergeTrack).getAttribute('transform'))
  const coordinates = track => ['x1', 'y1', 'x2', 'y2'].map(attr => Number(line(track).getAttribute(attr)))
  const [x1, y1, x2, y2] = coordinates(reviewTrack)
  const [mx, my] = coordinates(mergeTrack)
  expect(Math.abs((mx - x1) * (y2 - y1) - (my - y1) * (x2 - x1)) / Math.hypot(x2 - x1, y2 - y1)).toBeCloseTo(10)
  expect(line(mergeTrack).getAttribute('marker-end')).toMatch(/^url\(#/)
  expect(mergeTrack.querySelector('.netmap-beads')).not.toBeNull()
  expect(mergeTrack.querySelector('.netmap-pulse title').textContent).toBe('a task')
  const liveOnly = container.querySelector('[data-from="mini"][data-to="other"]')
  expect(liveOnly.querySelector('.netmap-pulse title').textContent).toBe('TASK-3 · reviewing')
  expect(liveOnly.querySelector('.netmap-track-line, .netmap-track-chip')).toBeNull()
  expect(getComputedStyle(pair).opacity).toBe('0.26')
  expect(getComputedStyle(line(reviewTrack)).strokeDasharray).toBe('none')
  const arc = [...container.querySelectorAll('.netmap-card:not([data-merger="true"])')]
    .sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left))
    .map(card => card.querySelector('input').value)
  expect(Math.abs(arc.indexOf('here') - arc.indexOf('other'))).toBe(1)

  const reviewer = container.querySelector('.netmap-agent[aria-label^="Reviewer, Reviewer"]')
  await act(async () => reviewer.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
  expect(container.querySelector('.netmap-reach')).not.toBeNull()
  await act(async () => reviewer.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })))
  expect(container.querySelector('.netmap-reach')).toBeNull()
  await act(async () => reviewer.focus())
  expect(container.querySelector('.netmap-reach')).not.toBeNull()
  await act(async () => reviewer.blur())
  expect(container.querySelector('.netmap-reach')).toBeNull()
  await draw('here', linked.map(node => node.id === 'studio' ? { ...node, state: 'offline' } : node))
  expect(pair.dataset.dimmed).toBe('false')
  expect(getComputedStyle(line(reviewTrack)).strokeDasharray).toBe('6 6')
  expect(mergeTrack.querySelector('.netmap-beads')).toBeNull()
})

it('shows a current command denial in the map panel and clears it when the mark clears', async () => {
  await render({ local: { ...local, bots: [{ ...local.bots[0], commandDeniedUntil: { p: Date.now() + 60_000 } }] } })
  const builder = panel().querySelector('[data-bot="l1"]')
  expect(builder.querySelector('.netmap-row-name').textContent).toContain('Builder')
  expect(builder.textContent).toContain('Cannot run commands')
  await render()
  expect(panel().textContent).not.toContain('Cannot run commands')
})

it('selects the requested computer on the map and focuses it in the list', async () => {
  await render({ focus: { nodeId: 'mini' } })
  expect(panel().textContent).toContain('Mac mini')
  localStorage.setItem('perkos.nodes.mode', 'list')
  await act(async () => radio('List').click())
  expect(document.activeElement).toBe(container.querySelector('#node-mini'))
})
