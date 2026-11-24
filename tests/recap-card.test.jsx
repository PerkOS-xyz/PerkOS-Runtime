// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RecapCard } from '../src/renderer/src/home/RecapCard'
import { HomeView } from '../src/renderer/src/home/HomeView'

vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: () => null }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => null, categoryHue: () => 0 }))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const sparky = { id: 'sparky', name: 'Sparky', role: '', avatar: 'sparky', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
const scout = { ...sparky, id: 'scout', name: 'Scout' }
const waiting = [
  { taskId: 't1', code: 'P-1', name: 'Fix the menu', projectId: 'p1', orgId: 'o1', reason: 'Ready for your review', ownerNode: 'n1', since: Date.now() - 3_600_000, action: 'open' },
  { taskId: 't2', code: 'P-2', name: 'Ship the page', projectId: 'p1', orgId: 'o1', reason: 'Ready to merge', pr: 'https://github.com/o/r/pull/7', ownerNode: 'n1', since: Date.now() - 7_200_000, action: 'open-pull-request' },
]
const summary = { chats: [], review: waiting, agents: [], graph: { nodes: [], links: [] }, projects: [{ projectId: 'p1', orgId: 'o1', name: 'Cafe site', total: 4, done: 2, review: 2, working: 0, agentIds: [], at: 1 }] }
const facts = (extra = {}) => ({ nodeId: 'n1', nodeName: 'Mac mini', from: 0, to: 1, projects: [{ id: 'p1', name: 'Cafe site' }], agents: [], steps: [], reviews: [], tasks: [], done: [], held: [], ...extra })

let root
let container
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

async function home(api, shown = summary, handlers = {}) {
  window.perkos = { desks: { list: async () => [] }, knowledge: { scopes: async () => [] }, onEvent: () => () => {}, ...api }
  await act(async () => { root.render(<HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={shown} firstDay={false} bots={[sparky, scout]} orgs={[{ id: 'o1', name: 'Cafe' }]} runtimes={[]} history={[]} live={undefined} notice={undefined} onOpenChat={() => {}} onOpenProject={() => {}} {...handlers} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={() => {}} onNewProject={() => {}} onNewAgent={() => {}} onStartDesk={() => {}} />) })
  await act(async () => {})
}

const maximize = title => act(async () => {
  container.querySelector(`button[aria-label="Maximize ${title}"]`).click()
})

async function renderRecap(api, shown = summary, handlers = {}) {
  window.perkos = api
  await act(async () => { root.render(<RecapCard waiting={shown.review} projects={shown.projects} onOpenProject={() => {}} {...handlers} />) })
}

it('names a computer it could not reach, and shows "?" for it in the 7 days table', async () => {
  await renderRecap({
    recap: { seen: async () => Date.now() - 5 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts() },
    nodes: {
      self: async () => ({ id: 'n1', name: 'Mac mini' }),
      list: async () => [{ id: 'n2', name: 'Mac Studio', state: 'online' }],
      call: async () => { throw new Error('unreachable') },
    },
  })
  await maximize('Recap')
  await act(async () => { [...container.querySelectorAll('.recap-switch button')].find(button => button.textContent === '7 days').click() })
  await act(async () => {})
  expect(container.querySelector('.recap-foot').textContent).toContain('Could not reach Mac Studio')
  expect(container.querySelector('.recap-foot').textContent).toContain('shared records of 1 computer')
  const head = [...container.querySelectorAll('.recap-week th[scope="col"]')].find(cell => cell.textContent === 'Mac Studio')
  expect(head.title).toBe('Mac Studio could not be reached')
  expect([...container.querySelectorAll('.recap-week tbody tr')][0].querySelectorAll('td')[1].textContent).toBe('?')
  // Seven bars, with a table for screen readers.
  expect(container.querySelectorAll('.recap-chart rect')).toHaveLength(7)
  expect(container.querySelectorAll('.recap-chart table tbody tr')).toHaveLength(7)
})

const nodes = { self: async () => ({ id: 'n1', name: 'Mac mini' }), list: async () => [], call: async () => { throw new Error('none') } }
const recap = { seen: async () => Date.now() - 6 * 3_600_000, markSeen: async () => Date.now() }

it('opens Nodes on the computer whose part of the Done bar was clicked', async () => {
  const done = [{ taskId: 'd1', projectId: 'p1', at: Date.now() - 1000, name: 'Done one', ownerNode: 'n1', code: 'P-9' }]
  const onOpenNodes = vi.fn()
  await renderRecap({ recap, stats: { get: async () => facts({ done }) }, nodes }, summary, { onOpenNodes })
  await maximize('Recap')
  await act(async () => { container.querySelector('.recap-bar button.recap-part').click() })
  expect(onOpenNodes).toHaveBeenCalledWith('n1')
})

it('opens Project settings at Review limit from Change the limit', async () => {
  const held = [{ projectId: 'p1', ms: 35 * 60_000, limit: 5 }]
  const onOpenProjectSettings = vi.fn()
  const onOpenProject = vi.fn()
  await renderRecap({ recap, stats: { get: async () => facts({ held }) }, nodes }, summary, { onOpenProjectSettings, onOpenProject })
  await maximize('Recap')
  const button = [...container.querySelectorAll('.recap-held button')].find(item => item.textContent === 'Change the limit')
  await act(async () => { button.click() })
  expect(onOpenProjectSettings).toHaveBeenCalledWith('p1', 'o1')
  expect(onOpenProject).not.toHaveBeenCalled()
})

it('keeps conversation and self-repair details in their Maximize dialogs', async () => {
  const raw = '<tool_result>{"error":"permission denied"}</tool_result>'
  const get = vi.fn(async () => facts({ repairs: [{ at: Date.now() - 1000, event: 'repair.asked', taskId: 't1', projectId: 'p1', reason: raw }] }))
  const onOpenChat = vi.fn()
  await home({ stats: { get }, nodes }, { ...summary, chats: [{ botId: 'scout', orgId: 'o1', at: Date.now(), snippet: raw }] }, { onOpenChat })
  const cards = [...container.querySelectorAll('.home-card')]
  expect(cards.map(card => card.querySelector('h2').textContent)).toEqual(['Conversations', 'Self-repair'])
  for (const card of cards) {
    expect(card.textContent).not.toContain(raw)
    expect(card.querySelectorAll('button[data-home-quick]:enabled')).toHaveLength(1)
    await maximize(card.querySelector('h2').textContent)
    expect(card.querySelector('dialog[open]').textContent).toContain(raw)
    await act(async () => { card.querySelector('dialog header button').click() })
    expect(card.querySelector('dialog')).toBeNull()
  }
  const reads = get.mock.calls.length
  for (const card of cards) await act(async () => { card.querySelector('[data-home-quick]').click() })
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith('scout', 'o1')
  expect(get.mock.calls.length).toBeGreaterThan(reads)
})

it('shows three decisions oldest first, expands the rest, and gives each one action', async () => {
  const openExternal = vi.fn(async () => {})
  const onOpenNeedsYou = vi.fn()
  const question = { questionId: 'q1', name: 'Coordinator question', projectId: 'p1', orgId: 'o1', since: Date.now(), reason: 'Open question', action: 'open' }
  const missingLink = { ...waiting[1], taskId: 't3', pr: undefined, since: Date.now() - 25 * 3_600_000 }
  const workload = async () => ({ computers: [{ id: 'n1', name: 'Mac mini', builderSlots: { used: 0, allowed: 1 } }] })
  await home({ openExternal, home: { workload } }, { ...summary, review: [...waiting, question, missingLink] }, { onOpenNeedsYou })
  const rows = () => [...container.querySelectorAll('.home-attention li')]
  expect(rows().map(row => row.querySelector('.home-chip').textContent)).toEqual(['Alert', 'Alert', 'Alert'])
  expect(rows().map(row => row.querySelector('button').textContent)).toEqual(['Open task', 'Open PR', 'Open task'])
  expect(rows().map(row => row.querySelector('.home-age').dataset.overdue)).toEqual(['true', 'false', 'false'])
  expect(rows()[0].textContent).toContain('Cafe site · Mac mini')
  expect(rows()[0].textContent).toContain('25 h')
  expect(container.querySelector('.home-attention p').textContent).toBe('P-2 Ship the page · Ready to merge')
  const attention = container.querySelector('[aria-label="Needs attention"]')
  expect(attention.querySelector('p').textContent).toBe('4 alerts')
  expect(attention.querySelector('strong').textContent).toBe('P-2 Ship the page')
  expect(attention.querySelector('.home-focus-secondary').textContent).toBe('Ready to merge · Waiting 25 h')
  const more = container.querySelector('[aria-label="Project alerts"] > button')
  expect(more.textContent).toBe('1 more')
  await act(async () => { more.click() })
  expect(rows()).toHaveLength(4)
  expect(rows()[3].querySelector('.home-chip').textContent).toBe('Question')
  expect(rows()[3].querySelector('button').textContent).toBe('Open question')
  expect(rows().map(row => row.querySelectorAll('button').length)).toEqual([1, 1, 1, 1])
  for (const row of rows()) await act(async () => { row.querySelector('button').click() })
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(waiting[1].pr)
  expect(onOpenNeedsYou.mock.calls).toEqual([[missingLink], [waiting[0]], [question]])
})

it('shows a plain headline when nothing waits', async () => {
  await renderRecap({
    recap: { seen: async () => Date.now() - 5 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts() },
    nodes: { self: async () => ({ id: 'n1', name: 'Mac mini' }), list: async () => [], call: async () => { throw new Error('none') } },
  }, { ...summary, review: [] })
  expect(container.querySelector('.home-card:has([aria-label="Maximize Recap"]) p').textContent).toBe('Nothing waiting for you')
  expect(container.querySelector('.recap-head')).toBeNull()
})

it('writes the seen mark from the quick action and opens the Today details next', async () => {
  const markSeen = vi.fn(async () => Date.now())
  await renderRecap({ recap: { ...recap, markSeen }, stats: { get: async () => facts() }, nodes })
  await maximize('Recap')
  expect(container.querySelector('.recap-held')).toBeNull()
  expect(container.querySelector('.recap-handled')).toBeNull()
  await act(async () => { container.querySelector('.home-card-detail-head button').click() })
  await act(async () => { container.querySelector('.home-card:has([aria-label="Maximize Recap"]) [data-home-quick]').click() })
  expect(markSeen).toHaveBeenCalledOnce()
  await maximize('Recap')
  expect(container.querySelector('.recap-head h3').textContent).toBe('Today')
})

it('shows the merge stall details in Home’s Needs you list and opens the project', async () => {
  const onOpenNeedsYou = vi.fn()
  const alert = {
    ...waiting[0], taskId: undefined, code: undefined, ownerNode: undefined, mergeStall: true,
    name: 'Merge turn stalled', reason: '2 approved tasks are waiting. TASK-343 holds the merge turn.',
  }
  await home({ nodes }, { ...summary, review: [alert] }, { onOpenNeedsYou })
  const item = container.querySelector('.home-attention li')
  expect(item.querySelector('p').textContent).toBe(alert.reason)
  expect(item.querySelector('button').textContent).toBe('Open project')
  await act(async () => item.querySelector('button').click())
  expect(onOpenNeedsYou).toHaveBeenCalledWith(alert)
})
