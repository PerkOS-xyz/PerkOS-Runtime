// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeView } from '../src/renderer/src/home/HomeView'

vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: () => null }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => null, categoryHue: () => 0 }))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const sparky = { id: 'sparky', name: 'Sparky', role: '', avatar: 'sparky', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
const waiting = [
  { taskId: 't1', code: 'P-1', name: 'Fix the menu', projectId: 'p1', orgId: 'o1', reason: 'Ready for your review', ownerNode: 'n1', since: Date.now() - 3_600_000, action: 'open' },
  { taskId: 't2', code: 'P-2', name: 'Ship the page', projectId: 'p1', orgId: 'o1', reason: 'Ready to merge', ownerNode: 'n1', since: Date.now() - 7_200_000, action: 'open-pull-request' },
]
const summary = { chats: [], review: waiting, agents: [], graph: { nodes: [], links: [] }, projects: [{ projectId: 'p1', orgId: 'o1', name: 'Cafe site', total: 4, done: 2, review: 2, working: 0, agentIds: [], at: 1 }] }
const facts = (extra = {}) => ({ nodeId: 'n1', nodeName: 'Mac mini', from: 0, to: 1, projects: [{ id: 'p1', name: 'Cafe site' }], agents: [], steps: [], reviews: [], tasks: [], done: [], held: [], ...extra })

let root
let container
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

async function home(api, shown = summary) {
  window.perkos = { desks: { list: async () => [] }, knowledge: { scopes: async () => [] }, onEvent: () => () => {}, ...api }
  await act(async () => { root.render(<HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={shown} firstDay={false} bots={[sparky]} orgs={[{ id: 'o1', name: 'Cafe' }]} runtimes={[]} history={[]} live={undefined} notice={undefined} onOpenChat={() => {}} onOpenProject={() => {}} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={() => {}} onNewProject={() => {}} onNewAgent={() => {}} onStartDesk={() => {}} />) })
  await act(async () => {})
}

it('lists what waits once, under Waiting for you, and never with the old group', async () => {
  const done = [{ taskId: 'd1', projectId: 'p1', at: Date.now() - 1000, name: 'Done one', ownerNode: 'n1', code: 'P-9' }]
  await home({
    recap: { seen: async () => Date.now() - 6 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts({ done }) },
    nodes: { self: async () => ({ id: 'n1', name: 'Mac mini' }), list: async () => [], call: async () => { throw new Error('none') } },
  })
  const text = container.querySelector('.home-pick').textContent
  expect(text).toContain('Waiting for you')
  expect(text).not.toContain('Waiting for your review')
  expect(container.querySelectorAll('.recap-wait li')).toHaveLength(2)
  // The longest wait first, with its own button.
  const rows = [...container.querySelectorAll('.recap-wait li')]
  expect(rows[0].textContent).toContain('P-2')
  expect(rows[0].querySelector('button').textContent).toBe('Open the pull request')
  expect(rows[1].querySelector('button').textContent).toBe('Open')
  expect(text.split('Fix the menu')).toHaveLength(2)
  expect(container.querySelector('.recap-hero').textContent).toBe('1 task Done')
  expect(container.querySelector('.recap-head h2').textContent).toBe('Since you looked, 6 h ago')
})

it('names a computer it could not reach, and shows "?" for it in the 7 days table', async () => {
  await home({
    recap: { seen: async () => Date.now() - 5 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts() },
    nodes: {
      self: async () => ({ id: 'n1', name: 'Mac mini' }),
      list: async () => [{ id: 'n2', name: 'Mac Studio', state: 'online' }],
      call: async () => { throw new Error('unreachable') },
    },
  })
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

it('starts folded when nothing is Done and nothing waits', async () => {
  await home({
    recap: { seen: async () => Date.now() - 5 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts() },
    nodes: { self: async () => ({ id: 'n1', name: 'Mac mini' }), list: async () => [], call: async () => { throw new Error('none') } },
  }, { ...summary, review: [] })
  expect(container.querySelector('.recap-folded').textContent).toContain('0 Done · 0 wait for you')
  expect(container.querySelector('.recap-head')).toBeNull()
})
