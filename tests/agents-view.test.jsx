// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentsView } from '../src/renderer/src/agents/AgentsView'
import { agentActivity } from '../src/renderer/src/agents/agentActivity'
import { useNodeAgentActivity } from '../src/renderer/src/agents/useNodeAgentActivity'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ConnectAgent } from '../src/renderer/src/settings/ConnectAgent'

const studio = { id: 'studio', name: 'Mac Studio', url: 'http://studio', state: 'online', linkedAt: 0, queued: [] }
const mini = { id: 'mini', name: 'Mac mini', url: 'http://mini', state: 'offline', lastSeenAt: new Date(2026, 10, 17, 14, 32).getTime(), linkedAt: 0, queued: [] }
const nodes = [studio, mini]
const bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const runtime = { id: 'codex', state: 'ready', label: 'Codex' }
const local = { agents: [{ ...bot, name: 'Local Codex' }], runtimes: [runtime], activity: { loads: [], work: [], live: new Set() } }
const teams = {
  studio: { bots: [{ ...bot, name: 'Studio Codex' }], runtimes: [runtime] },
  mini: { bots: [{ ...bot, name: 'Mini Codex' }], runtimes: [runtime] },
}
const load = { botId: bot.id, current: 'Fix the board', backlog: 3, working: 1, review: 2, done: 7 }
const work = [{ agentId: bot.id, state: 'working' }]
const onEdit = vi.fn()
const onChat = vi.fn()
const noop = () => {}
let container, root, call, remoteTrustedRoutes

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  call = vi.fn(async (_nodeId, method) => {
    if (method === 'home.summary') return { agents: [load] }
    if (method === 'tasks.work') return work
    return []
  })
  const facts = (done, firstApproved) => ({ activity: { at: Date.now(), today: { done, reviews: 0, failures: [] }, week: { codex: { done, firstApproved } } } })
  remoteTrustedRoutes = vi.fn(async () => ['local', 'own-vendor'])
  vi.stubGlobal('perkos', {
    stats: { get: async () => facts(6, 3) },
    runtimes: { trustedRoutes: vi.fn(async () => ['local', 'own-vendor']) },
    nodes: {
      call: (id, method, ...args) => {
        if (method === 'stats.get') return Promise.resolve(facts(4, 2))
        if (method === 'runtimes.trustedRoutes') return remoteTrustedRoutes(id)
        return call(id, method, ...args)
      },
      self: async () => ({ id: 'local' }),
    },
    onEvent: () => noop,
  })
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function Page({ page, paired, nodes, localTeam = local }) {
  const activity = useNodeAgentActivity(nodes, page === 'agents' || page === 'nodes')
  return <OnDevice.Provider value={paired}>
    {page === 'agents' && <AgentsView local={localTeam} {...{ nodes, teams, activity, onEdit, onChat }} onNew={noop} />}
    {page === 'nodes' && <NodesView {...{ nodes, teams, activity, onChat }} local={{ id: 'here', name: 'This computer', bots: localTeam.agents, runtimes: localTeam.runtimes, activity: localTeam.activity }} onEditLocal={onEdit} />}
  </OnDevice.Provider>
}

const render = (page, paired = false, computers = nodes) => act(async () => root.render(<Page page={page} paired={paired} nodes={computers} />))
const section = name => container.querySelector(`section[aria-label="${name}"]`)
const button = (within, label) => [...within.querySelectorAll('button')].find(item => item.textContent.trim() === label)
const notePolicy = name => section(name).querySelector('.agent-week').textContent

it('edits the seat’s own settings and lets the lender pick from the filtered lending notes', async () => {
  const saveLendingSeat = vi.fn(async () => {})
  const lendingNotes = vi.fn(async () => [{ id: 'shared', scopeId: 'global', title: 'Shared checklist', scope: 'Global' }])
  window.perkos.remote = {
    lendingSeats: async () => [{ id: 'seat', name: 'Guest', role: 'Reviewer', instructions: 'Guest guidance.',
      runtime: 'codex', model: '', pack: [], route: { modelRoute: 'Codex', routeClass: 'own-vendor' } }],
    lendingNotes, saveLendingSeat,
  }
  const localTeam = { ...local, runtimes: [{ ...runtime, routeClass: 'own-vendor', models: [], defaultModel: '' }] }
  const display = paired => act(async () => root.render(<Page page="agents" paired={paired} nodes={[]} localTeam={localTeam} />))
  await display(true)
  expect(button(container, 'Guest seats')).toBeUndefined()
  expect(lendingNotes).not.toHaveBeenCalled()
  await display(false)
  await act(async () => button(container, 'Guest seats').click())
  const editor = section('Guest seats')
  expect(lendingNotes).toHaveBeenCalledOnce()
  expect(editor.textContent).toContain('Shared checklist')
  await act(async () => {
    const picker = editor.querySelector('select')
    picker.value = 'seat'
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const form = editor.querySelector('form')
  expect(form.elements.instructions.value).toBe('Guest guidance.')
  form.querySelector('input[type=checkbox]').checked = true
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(saveLendingSeat).toHaveBeenCalledWith('seat', {
    name: 'Guest', role: 'Reviewer', instructions: 'Guest guidance.', runtime: 'codex', model: '',
    pack: [{ id: 'shared', scopeId: 'global' }],
  })
})

it.each([
  ['local', ['local', 'own-vendor'], 'Open, Trusted, and Private notes', 'local model'],
  ['own-vendor', ['local', 'own-vendor'], 'Open and Trusted notes', 'own vendor CLI'],
  ['free', ['local', 'own-vendor'], 'Open notes', 'free provider'],
  ['local', [], 'Open and Private notes', 'local model'],
  ['free', ['free'], 'Open and Trusted notes', 'free provider'],
  ['paid-api', [], 'Open notes', 'Paid API'],
  [undefined, ['local', 'own-vendor'], 'unavailable', 'unknown'],
])('shows the configured note policy and reported class for the %s route', async (routeClass, trusted, policy, report) => {
  window.perkos.runtimes.trustedRoutes.mockResolvedValue(trusted)
  const localTeam = { ...local, runtimes: [{ ...runtime, routeClass }] }
  await act(async () => root.render(<Page page="agents" nodes={[]} localTeam={localTeam} />))
  expect(notePolicy('This computer')).toBe(`Note policy: ${policy} · Reported route: ${report}`)
})

it.each([
  ['community/model', 'Open and Trusted notes · Reported route: free provider'],
  ['missing/model', 'unavailable · Reported route: unknown'],
  ['community', 'unavailable · Reported route: unknown'],
])('uses the reported provider for %s without assuming its default', async (model, line) => {
  const status = { ...runtime, id: 'free', routeClass: 'paid-api', providerRouteClasses: { community: 'free' } }
  const localTeam = { ...local, agents: [{ ...bot, runtime: 'free', model }], runtimes: [status] }
  window.perkos.runtimes.trustedRoutes.mockResolvedValue(['free'])
  await act(async () => root.render(<Page page="agents" nodes={[]} localTeam={localTeam} />))
  expect(notePolicy('This computer')).toBe(`Note policy: ${line}`)
})

it.each([
  ['', 'Open, Trusted, and Private notes · Reported route: local model'],
  ['actual:cloud', 'Open and Trusted notes · Reported route: own vendor CLI'],
  ['unclassified', 'unavailable · Reported route: unknown'],
])('uses the advertised Ollama class for model %j', async (model, line) => {
  const status = { ...runtime, id: 'ollama', routeClass: 'local', modelRouteClasses: { 'actual:cloud': 'own-vendor' } }
  const localTeam = { ...local, agents: [{ ...bot, runtime: 'ollama', model, routeClass: 'local' }], runtimes: [status] }
  await act(async () => root.render(<Page page="agents" nodes={[]} localTeam={localTeam} />))
  expect(notePolicy('This computer')).toBe(`Note policy: ${line}`)
})

it('keeps the route reported by older Ollama nodes without inferring their model’s note policy', async () => {
  const linked = { studio: {
    bots: [{ ...bot, runtime: 'ollama', model: 'example:cloud' }],
    runtimes: [{ ...runtime, id: 'ollama', routeClass: 'local' }],
  } }
  await act(async () => root.render(<AgentsView local={local} nodes={[studio]} teams={linked} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  expect(notePolicy(studio.name)).toBe('Note policy: unavailable · Reported route: local model')
})

it('shows a reported agent route when the remote runtime omits route metadata', async () => {
  const linked = { studio: { ...teams.studio, bots: [{ ...bot, routeClass: 'own-vendor' }] } }
  await act(async () => root.render(<AgentsView local={local} nodes={[studio]} teams={linked} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  expect(notePolicy(studio.name)).toBe('Note policy: unavailable · Reported route: own vendor CLI')
})

it.each([
  ['rejects', () => Promise.reject(new Error('Unknown method'))],
  ['returns no result', async () => undefined],
  ['returns an invalid route list', async () => ['invalid']],
])('leaves remote policy unavailable when the RPC %s', async (_behavior, rpc) => {
  const runtimes = [{ ...runtime, routeClass: 'own-vendor' }]
  const localTeam = { ...local, runtimes }
  const linked = { studio: { ...teams.studio, runtimes } }
  remoteTrustedRoutes.mockImplementation(rpc)
  await act(async () => root.render(<AgentsView local={localTeam} nodes={[studio]} teams={linked} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  expect(notePolicy('This computer')).toBe('Note policy: Open and Trusted notes · Reported route: own vendor CLI')
  expect(notePolicy(studio.name)).toBe('Note policy: unavailable · Reported route: own vendor CLI')
})

it('uses each linked computer’s trust setting and leaves offline settings unavailable', async () => {
  const localTeam = { ...local, runtimes: [{ ...runtime, routeClass: 'own-vendor' }] }
  const linked = {
    studio: { ...teams.studio, runtimes: [{ ...runtime, routeClass: 'own-vendor' }] },
    mini: { ...teams.mini, bots: [{ ...teams.mini.bots[0], routeClass: 'own-vendor' }], runtimes: [] },
  }
  remoteTrustedRoutes.mockResolvedValue([])
  await act(async () => root.render(<AgentsView local={localTeam} nodes={nodes} teams={linked} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  expect(notePolicy('This computer')).toBe('Note policy: Open and Trusted notes · Reported route: own vendor CLI')
  expect(notePolicy(studio.name)).toBe('Note policy: Open notes · Reported route: own vendor CLI')
  expect(notePolicy(mini.name)).toBe('Note policy: unavailable · Reported route: own vendor CLI')
  expect(remoteTrustedRoutes.mock.calls).toEqual([[studio.id]])

  remoteTrustedRoutes.mockResolvedValue(['own-vendor'])
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(notePolicy(studio.name)).toBe('Note policy: Open and Trusted notes · Reported route: own vendor CLI')
})

it.each(['offline render', 'batched offline update'])('waits for fresh trust settings after reconnecting with a %s and ignores the old answer', async transition => {
  const runtimes = [{ ...runtime, routeClass: 'own-vendor' }]
  const localTeam = { ...local, runtimes }
  const linked = { studio: { ...teams.studio, runtimes }, mini: { ...teams.mini, runtimes } }
  const onlineMini = { ...mini, state: 'online' }
  const oldPoll = Promise.withResolvers()
  const reconnect = Promise.withResolvers()
  let studioPolicy = Promise.resolve(['own-vendor'])
  remoteTrustedRoutes.mockImplementation(id => id === studio.id ? studioPolicy : Promise.resolve(['own-vendor']))
  const show = node => act(async () => root.render(<AgentsView local={localTeam} nodes={[node, onlineMini]} teams={linked} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  const trusted = 'Note policy: Open and Trusted notes · Reported route: own vendor CLI'
  const unavailable = 'Note policy: unavailable · Reported route: own vendor CLI'

  await show(studio)
  expect(notePolicy(studio.name)).toBe(trusted)
  studioPolicy = oldPoll.promise
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(notePolicy(studio.name)).toBe(trusted)

  if (transition === 'offline render') {
    await show({ ...studio, state: 'offline' })
    expect(notePolicy(studio.name)).toBe(unavailable)
  }
  studioPolicy = reconnect.promise
  await show(transition === 'offline render' ? studio : { ...studio, lastSeenAt: 1 })
  expect(notePolicy(studio.name)).toBe(unavailable)
  expect(notePolicy('This computer')).toBe(trusted)
  expect(notePolicy(mini.name)).toBe(trusted)

  await act(async () => oldPoll.resolve(['own-vendor']))
  expect(notePolicy(studio.name)).toBe(unavailable)
  await act(async () => reconnect.resolve([]))
  expect(notePolicy(studio.name)).toBe('Note policy: Open notes · Reported route: own vendor CLI')
})

it('groups the computers and shows each agent’s activity and counts from its own computer', async () => {
  await render('agents')
  expect([...container.querySelectorAll('section')].map(item => item.getAttribute('aria-label'))).toEqual(['This computer', 'Mac Studio', 'Mac mini'])
  expect(container.querySelector('.source').textContent).toBe('3 agents on 3 computers · 1 working now')
  expect(section('This computer').querySelector('.agent-card-doing').textContent).toBe('Free for the next task')
  const online = section('Mac Studio')
  expect(online.querySelector('.agent-card-doing').textContent).toBe('Working on Fix the board')
  expect([...online.querySelectorAll('dd')].map(item => item.textContent)).toEqual(['3', '1', '2', '4'])
  expect(online.textContent).toContain('4 Done this week · 2 approved first time')
  const offline = section('Mac mini')
  expect(offline.querySelector('.agent-card').dataset.offline).toBe('true')
  expect(offline.textContent).toContain('Offline since 14:32')
  expect(offline.querySelector('.agent-card-load')).toBeNull()
  expect(button(offline, 'Edit').disabled).toBe(true)
  act(() => button(online, 'Edit').click())
  act(() => button(online, 'Chat').click())
  expect(onEdit).toHaveBeenCalledWith(teams.studio.bots[0], studio)
  expect(onChat).toHaveBeenCalledWith(bot.id, studio)
  expect(call.mock.calls.every(([id]) => id === studio.id)).toBe(true)
})

it('filters by computer and keeps the working counts visible on paired devices', async () => {
  await render('agents', true)
  const filters = container.querySelector('.agents-filters')
  expect([...filters.querySelectorAll('button')].map(item => item.textContent)).toEqual(['All 1 working', 'This computer 0 working', 'Mac Studio 1 working', 'Mac mini 0 working'])
  act(() => button(filters, 'Mac Studio 1 working').click())
  expect(section('This computer')).toBeNull()
  expect(section('Mac mini')).toBeNull()
  expect(section('Mac Studio').textContent).toContain('Studio Codex')
  expect(button(section('Mac Studio'), 'Edit')).toBeUndefined()
  expect(button(container, '+ New agent')).toBeUndefined()
  act(() => button(filters, 'All 1 working').click())
  expect(section('This computer')).not.toBeNull()
})

it('refreshes no more than every ten seconds and makes no activity calls while Agents is closed', async () => {
  const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  await render('home')
  await advance(10000)
  expect(call).not.toHaveBeenCalled()
  await render('agents')
  expect(call).toHaveBeenCalledTimes(3)
  await advance(9999)
  expect(call).toHaveBeenCalledTimes(3)
  call.mockImplementation(async (_id, method) => method === 'home.summary' ? { agents: [{ ...load, current: 'The next task', done: 8 }] } : method === 'tasks.work' ? work : [])
  await advance(1)
  expect(call).toHaveBeenCalledTimes(6)
  expect(section('Mac Studio').textContent).toContain('Working on The next task')
  expect(section('Mac Studio').querySelector('[data-stage="done"] dd').textContent).toBe('4')
  await render('home')
  await advance(15000)
  expect(call).toHaveBeenCalledTimes(6)
})

it.each(['agents', 'nodes'])('pauses linked activity in hidden %s even when Chromium remains visible', async page => {
  const initial = Promise.withResolvers()
  const listeners = new Set()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: () => initial.promise,
    onWindowVisible: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  const native = visible => act(async () => {
    for (const listener of listeners) listener(visible)
  })
  const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  const activityCalls = () => call.mock.calls.filter(([, method]) => ['home.summary', 'tasks.work', 'chats.live'].includes(method))
  const doing = () => section(studio.name).querySelector('.agent-card-doing').textContent
  localStorage.setItem('perkos.nodes.mode', 'list')

  expect(document.visibilityState).toBe('visible')
  await render(page)
  expect(listeners.size).toBeGreaterThan(0)
  const beforeVisibility = activityCalls().length
  await native(false)
  await act(async () => initial.resolve(true))
  await advance(20_000)
  await render(page, false, [{ ...studio, queued: [] }, mini])
  expect({ beforeVisibility, whileHidden: activityCalls().length - beforeVisibility }).toEqual({ beforeVisibility: 0, whileHidden: 0 })

  await native(true)
  expect(activityCalls()).toEqual([[studio.id, 'home.summary'], [studio.id, 'tasks.work'], [studio.id, 'chats.live']])
  expect(doing()).toBe('Working on Fix the board')
  await native(false)
  await render(page, false, [{ ...studio, queued: [] }, mini])
  expect(doing()).toBe('Working on Fix the board')
  expect(activityCalls()).toHaveLength(3)

  const refreshed = { ...load, current: 'Refreshed on reopen' }
  call.mockImplementation(async (_id, method) => method === 'home.summary' ? { agents: [refreshed] } : method === 'tasks.work' ? work : [])
  await native(true)
  expect(activityCalls()).toHaveLength(6)
  expect(doing()).toBe('Working on Refreshed on reopen')
  await render('home')
  expect(listeners.size).toBe(0)
  await native(true)
  await advance(20_000)
  expect(activityCalls()).toHaveLength(6)
})

it('keeps the cached activity without an extra render on hidden node updates', async () => {
  let windowChanged = noop
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => true,
    onWindowVisible: listener => { windowChanged = listener },
  })
  const renders = vi.fn()
  function Activity({ computers }) {
    renders(useNodeAgentActivity(computers, true))
    return null
  }
  const show = computers => act(async () => root.render(<Activity computers={computers} />))
  await show(nodes)
  expect(renders.mock.lastCall[0][studio.id].loads).toEqual([load])
  await act(async () => windowChanged(false))
  renders.mockClear()
  await show([{ ...studio, queued: [] }, mini])
  await act(async () => vi.advanceTimersByTimeAsync(20_000))
  expect(renders).toHaveBeenCalledOnce()
  expect(renders.mock.lastCall[0][studio.id].loads).toEqual([load])
})

function watchNativeVisibility() {
  const listeners = new Set()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => true,
    onWindowVisible: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  return visible => act(async () => { for (const listener of listeners) listener(visible) })
}

it('refreshes after a pending read settles without reusing activity from before a reconnect', async () => {
  const native = watchNativeVisibility()
  const initial = Promise.withResolvers()
  const current = Promise.withResolvers()
  call.mockImplementation(async (_id, method) => method === 'home.summary' ? initial.promise : method === 'tasks.work' ? work : [])
  await render('agents')
  expect(call).toHaveBeenCalledTimes(3)

  await native(false)
  await render('agents', false, [{ ...studio, state: 'offline' }, mini])
  await render('agents', false, [{ ...studio }, mini])
  await native(true)
  expect(call).toHaveBeenCalledTimes(3)
  expect(section(studio.name).textContent).toContain('Waiting for activity…')

  call.mockImplementation(async (_id, method) => method === 'home.summary' ? current.promise : method === 'tasks.work' ? work : [])
  await act(async () => initial.resolve({ agents: [{ ...load, current: 'Old activity' }] }))
  expect(call).toHaveBeenCalledTimes(6)
  expect(section(studio.name).textContent).not.toContain('Old activity')
  expect(section(studio.name).textContent).toContain('Waiting for activity…')
  await act(async () => current.resolve({ agents: [{ ...load, current: 'New activity' }] }))
  expect(section(studio.name).textContent).toContain('Working on New activity')
})

it('waits for all outstanding reads before refreshing after a partial failure', async () => {
  const native = watchNativeVisibility()
  const pendingWork = Promise.withResolvers()
  call.mockImplementation(async (_id, method) => {
    if (method === 'home.summary') throw new Error('Summary was unavailable')
    return method === 'tasks.work' ? pendingWork.promise : []
  })
  await render('agents')
  expect(call).toHaveBeenCalledTimes(3)
  await native(false)
  await native(true)
  expect(call).toHaveBeenCalledTimes(3)
  expect(section(studio.name).textContent).toContain('Waiting for activity…')

  call.mockImplementation(async (_id, method) => {
    if (method === 'chats.live') throw new Error('Older node has no live chat listing')
    return method === 'home.summary' ? { agents: [load] } : work
  })
  await act(async () => pendingWork.resolve(work))
  expect(call).toHaveBeenCalledTimes(6)
  expect(section(studio.name).textContent).toContain('Working on Fix the board')
})

it('polls connected agents at ten-second intervals only while the settings are mounted', async () => {
  const connection = { list: vi.fn(async () => []) }
  const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  await act(async () => root.render(<ConnectAgent connection={connection} enabled />))
  await advance(9_999)
  expect(connection.list).toHaveBeenCalledOnce()
  await advance(1)
  expect(connection.list).toHaveBeenCalledTimes(2)
  await act(async () => root.render(null))
  await advance(10_000)
  expect(connection.list).toHaveBeenCalledTimes(2)
})

it('opens Nodes directly with local agents and refreshes linked activity while it stays open', async () => {
  localStorage.setItem('perkos.nodes.mode', 'list')
  await render('nodes')
  const here = section('This computer')
  const studioSection = section('Mac Studio')
  expect(here.querySelector('.agent-card-name').textContent).toBe('Local Codex')
  expect(here.querySelector('.agent-card-doing').textContent).toBe('Free')
  expect(studioSection.querySelector('.agent-card-doing').textContent).toBe('Working on Fix the board')
  expect(section('Mac mini').textContent).toContain('Offline since 14:32')
  act(() => button(here, 'Chat').click())
  expect(onChat).toHaveBeenCalledWith(undefined, local.agents[0].id)
  act(() => button(studioSection, 'Chat').click())
  expect(onChat).toHaveBeenCalledWith(studio.id, bot.id)

  call.mockImplementation(async (_id, method) => method === 'home.summary' ? { agents: [] } : method === 'chats.live' ? [{ botId: bot.id }] : [])
  await act(async () => vi.advanceTimersByTimeAsync(10000))
  expect(studioSection.querySelector('.agent-card-doing').textContent).toBe('Free')
  expect(here.querySelector('.agent-card-doing').textContent).toBe('Free')
})

it('uses the same status line in both views for the same agent activity', async () => {
  const reviewing = [{ ...work[0], activity: 'Reviewing Fix the board' }]
  call.mockImplementation(async (_id, method) => method === 'home.summary' ? { agents: [load] } : method === 'tasks.work' ? reviewing : [])
  const expected = agentActivity(bot.id, { loads: [load], work: reviewing, live: new Set() }, runtime, studio).doing
  expect(expected).toBe('Reviewing Fix the board')
  await render('agents')
  expect(section('Mac Studio').querySelector('.agent-card-doing').textContent).toBe(expected)
  // The list's cards; the map shows the same text in its own tests.
  localStorage.setItem('perkos.nodes.mode', 'list')
  await render('nodes')
  expect(section('Mac Studio').querySelector('.agent-card-doing').textContent).toBe(expected)
})

it('shows matching local and linked task counts when Nodes is opened first', async () => {
  const localTeam = { ...local, activity: { ...local.activity, loads: [{ ...load, current: 'Local task', backlog: 8, working: 4, review: 5, done: 9 }] } }
  const computers = [{ ...studio, queued: [{ botId: bot.id, state: 'waiting' }] }, mini]
  const show = page => act(async () => root.render(<Page page={page} nodes={computers} localTeam={localTeam} />))
  const counts = name => {
    const card = [...container.querySelectorAll('.agent-card')].find(item => item.querySelector('.agent-card-name').textContent === name)
    return [...card.querySelectorAll('dt, dd')].map(item => item.textContent)
  }
  // The list's cards carry the counts.
  localStorage.setItem('perkos.nodes.mode', 'list')
  await show('nodes')
  expect(call).toHaveBeenCalledWith(studio.id, 'home.summary')
  const localCounts = counts('Local Codex')
  const linkedCounts = counts('Studio Codex')
  expect(localCounts).toEqual(['Backlog', '8', 'Working', '4', 'Review', '5', 'Done', '6'])
  expect(linkedCounts).toEqual(['Backlog', '3', 'Working', '1', 'Review', '2', 'Done', '4'])
  expect(section('Mac Studio').textContent).toContain('Working on Fix the board')
  expect(section('Mac Studio').querySelector('.computer-waiting').textContent).toBe('1 waiting')
  await show('agents')
  expect(counts('Local Codex')).toEqual(localCounts)
  expect(counts('Studio Codex')).toEqual(linkedCounts)
})

it('asks immediately on reconnect and waits for the new answer before showing work again', async () => {
  await render('agents')
  await render('agents', false, [{ ...studio, state: 'offline', lastSeenAt: 1 }, mini])
  expect(section('Mac Studio').querySelector('.agent-card-load')).toBeNull()
  const reconnect = Promise.withResolvers()
  call.mockImplementation(async (_id, method) => method === 'home.summary' ? reconnect.promise : method === 'tasks.work' ? work : [])
  await render('agents', false, [{ ...studio, lastSeenAt: 2 }, mini])
  expect(section('Mac Studio').textContent).toContain('Waiting for activity…')
  expect(container.querySelector('.source').textContent).toContain('0 working now')
  expect(call).toHaveBeenCalledTimes(6)
  await act(async () => reconnect.resolve({ agents: [{ ...load, current: 'New connection' }] }))
  expect(section('Mac Studio').textContent).toContain('Working on New connection')
})

it.each([
  [undefined, undefined, false],
  [{ ...runtime, state: 'busy' }, undefined, false],
  [{ ...runtime, modelCatalog: [] }, undefined, true],
  [{ ...runtime, modelCatalog: [] }, { model: 'reported', effort: 'high' }, false],
])('only labels effort unavailable for a known ready catalog', async (status, observedRuntime, unavailable) => {
  await act(async () => root.render(<AgentsView local={{ ...local, agents: [{ ...bot, effort: 'high', observedRuntime }], runtimes: status ? [status] : [] }} nodes={[]} teams={{}} activity={{}} onEdit={onEdit} onChat={onChat} onNew={noop} />))
  expect(container.textContent.includes('Effort unavailable on this computer')).toBe(unavailable)
})
