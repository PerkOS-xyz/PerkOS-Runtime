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
let container, root, call

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  call = vi.fn(async (_nodeId, method) => {
    if (method === 'home.summary') return { agents: [load] }
    if (method === 'tasks.work') return work
    return []
  })
  const facts = (done, firstApproved) => ({ activity: { at: Date.now(), today: { done, reviews: 0, failures: [] }, week: { codex: { done, firstApproved } } } })
  vi.stubGlobal('perkos', {
    stats: { get: async () => facts(6, 3) },
    nodes: {
      call: (id, method, ...args) => method === 'stats.get' ? Promise.resolve(facts(4, 2)) : call(id, method, ...args),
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

it('waits for the reconnected computer’s answer before showing work again', async () => {
  await render('agents')
  await render('agents', false, [{ ...studio, state: 'offline', lastSeenAt: 1 }, mini])
  expect(section('Mac Studio').querySelector('.agent-card-load')).toBeNull()
  await render('agents', false, [{ ...studio, lastSeenAt: 2 }, mini])
  expect(section('Mac Studio').textContent).toContain('Waiting for activity…')
  expect(container.querySelector('.source').textContent).toContain('0 working now')
  expect(call).toHaveBeenCalledTimes(3)
  await act(async () => vi.advanceTimersByTimeAsync(10000))
  expect(section('Mac Studio').textContent).toContain('Working on Fix the board')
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
