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

it('gives each Home card one working quick action and keeps details behind Maximize', async () => {
  const raw = '<tool_result>{"error":"permission denied"}</tool_result>'
  const get = vi.fn(async () => facts({
    repairs: [{ at: Date.now() - 1000, event: 'repair.asked', taskId: 't1', projectId: 'p1', reason: raw }],
  }))
  const onOpenProject = vi.fn()
  const onOpenChat = vi.fn()
  const markSeen = vi.fn(async () => Date.now())
  await home(
    { recap: { ...recap, markSeen }, stats: { get }, nodes },
    { ...summary, review: [{ ...waiting[0], reason: raw }, waiting[1]], chats: [{ botId: 'scout', orgId: 'o1', at: Date.now(), snippet: raw }] },
    { onOpenProject, onOpenChat },
  )
  const cards = [...container.querySelectorAll('.home-card:has([data-home-quick])')]
  expect(cards.map(card => card.querySelector('h2').textContent)).toEqual(['Project rings', 'Recap', 'Projects', 'Conversations', 'Self-repair'])
  expect(container.querySelector('.home-pick').textContent).not.toContain(raw)
  const needsYou = container.querySelector('.home-card:has(.needs-you-items)')
  expect(needsYou.textContent).not.toContain('Mac mini')
  await maximize('Needs you')
  const waitingDialog = needsYou.querySelector('dialog[open]')
  expect(waitingDialog.querySelector('dd').textContent).toBe('Ready to merge')
  expect(waitingDialog.textContent).toContain('Computer: Mac mini')
  expect(waitingDialog.textContent).toContain('Project: Cafe site')
  expect(waitingDialog.textContent).toContain('Waiting for')
  expect([...waitingDialog.querySelectorAll('dd')].map(reason => reason.textContent)).toContain(raw)
  await act(async () => { waitingDialog.querySelector('header button').click() })
  expect(needsYou.textContent).not.toContain(raw)
  const detailText = ['2 of 4 tasks done', 'Since you looked', 'Cafe site', raw, raw]
  for (const [index, card] of cards.entries()) {
    const title = card.querySelector('h2').textContent
    expect(card.querySelectorAll('.home-card-actions button')).toHaveLength(2)
    expect(card.querySelectorAll('button[data-home-quick]:enabled')).toHaveLength(1)
    expect(card.textContent).not.toContain(detailText[index])
    expect(card.querySelector('dialog')).toBeNull()
    await maximize(title)
    const dialog = card.querySelector('dialog[open]')
    expect(dialog.textContent).toContain(detailText[index])
    await act(async () => { dialog.querySelector('header button').click() })
    expect(card.querySelector('dialog')).toBeNull()
  }
  const readsBeforeRefresh = get.mock.calls.length
  for (const card of cards) {
    await act(async () => { card.querySelector('[data-home-quick]').click() })
  }
  expect(markSeen).toHaveBeenCalledOnce()
  expect(onOpenProject.mock.calls).toEqual([['p1', 'o1'], ['p1', 'o1']])
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith('scout', 'o1')
  expect(get.mock.calls.length).toBeGreaterThan(readsBeforeRefresh + 1)
})

it('lists what waits once, under Needs you beside the recap', async () => {
  const done = [{ taskId: 'd1', projectId: 'p1', at: Date.now() - 1000, name: 'Done one', ownerNode: 'n1', code: 'P-9' }]
  await home({
    recap: { seen: async () => Date.now() - 6 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts({ done }) },
    nodes: { ...nodes, list: async () => [{ id: 'n2', name: 'Mac Studio', state: 'offline' }] },
  }, { ...summary, review: [waiting[0], { ...waiting[1], ownerNode: 'n2' }] })
  const text = container.querySelector('.home-pick').textContent
  expect(text).toContain('Needs you')
  expect(text).not.toContain('Waiting for your review')
  expect(container.querySelectorAll('.needs-you-items li')).toHaveLength(2)
  // The longest wait first, with its own button.
  const rows = [...container.querySelectorAll('.needs-you-items li')]
  expect(rows.map(row => [...row.children].map(child => child.tagName))).toEqual([['P', 'BUTTON'], ['P', 'BUTTON']])
  expect(rows.map(row => row.querySelector('p').textContent)).toEqual([
    'The pull request for “P-2 Ship the page” needs your attention.',
    '“P-1 Fix the menu” needs your attention.',
  ])
  expect(rows[0].textContent).not.toContain('Mac Studio')
  expect(rows[0].querySelector('button').textContent).toBe('Open the pull request')
  expect(rows[1].querySelector('button').textContent).toBe('Open task')
  expect(text.split('Fix the menu')).toHaveLength(2)
  await maximize('Recap')
  expect(container.querySelectorAll('.needs-you-items li')).toHaveLength(2)
  expect(container.querySelector('.home-card-detail .home-card:has(.needs-you-items)')).toBeNull()
  expect(container.querySelector('.recap-hero').textContent).toBe('1 task Done')
  expect(container.querySelector('.recap-head h3').textContent).toBe('Since you looked, 6 h ago')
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
  await home({ recap, stats: { get: async () => facts({ done }) }, nodes }, summary, { onOpenNodes })
  await maximize('Recap')
  await act(async () => { container.querySelector('.recap-bar button.recap-part').click() })
  expect(onOpenNodes).toHaveBeenCalledWith('n1')
})

it('opens Project settings at Review limit from Change the limit', async () => {
  const held = [{ projectId: 'p1', ms: 35 * 60_000, limit: 5 }]
  const onOpenProjectSettings = vi.fn()
  const onOpenProject = vi.fn()
  await home({ recap, stats: { get: async () => facts({ held }) }, nodes }, summary, { onOpenProjectSettings, onOpenProject })
  await maximize('Recap')
  const button = [...container.querySelectorAll('.recap-held button')].find(item => item.textContent === 'Change the limit')
  await act(async () => { button.click() })
  expect(onOpenProjectSettings).toHaveBeenCalledWith('p1', 'o1')
  expect(onOpenProject).not.toHaveBeenCalled()
})

it('opens the decision for each item and falls back to the task when the pull request link is missing', async () => {
  const openExternal = vi.fn(async () => {})
  const onOpenNeedsYou = vi.fn()
  const question = { questionId: 'q1', name: 'Coordinator question', projectId: 'p1', orgId: 'o1', since: Date.now(), reason: 'Open question', action: 'open' }
  const missingLink = { ...waiting[1], taskId: 't3', pr: undefined }
  await home({ openExternal }, { ...summary, review: [...waiting, question, missingLink] }, { onOpenNeedsYou })
  const buttons = [...container.querySelectorAll('.needs-you-items button')]
  expect(buttons.map(button => button.textContent)).toEqual(['Open the pull request', 'Open task', 'Open task', 'Open question'])
  for (const button of buttons) await act(async () => { button.click() })
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(waiting[1].pr)
  expect(onOpenNeedsYou.mock.calls).toEqual([[missingLink], [waiting[0]], [question]])
})

it('shows a plain headline when nothing waits', async () => {
  await home({
    recap: { seen: async () => Date.now() - 5 * 3_600_000, markSeen: async () => Date.now() },
    stats: { get: async () => facts() },
    nodes: { self: async () => ({ id: 'n1', name: 'Mac mini' }), list: async () => [], call: async () => { throw new Error('none') } },
  }, { ...summary, review: [] })
  expect(container.querySelector('.home-card:has([aria-label="Maximize Recap"]) p').textContent).toBe('Nothing waiting for you')
  expect(container.querySelector('.recap-head')).toBeNull()
})

it('writes the seen mark from the quick action and opens the Today details next', async () => {
  const markSeen = vi.fn(async () => Date.now())
  await home({ recap: { ...recap, markSeen }, stats: { get: async () => facts() }, nodes })
  await maximize('Recap')
  expect(container.querySelector('.recap-held')).toBeNull()
  expect(container.querySelector('.recap-handled')).toBeNull()
  await act(async () => { container.querySelector('.home-card-detail-head button').click() })
  await act(async () => { container.querySelector('.home-card:has([aria-label="Maximize Recap"]) [data-home-quick]').click() })
  expect(markSeen).toHaveBeenCalledOnce()
  await maximize('Recap')
  expect(container.querySelector('.recap-head h3').textContent).toBe('Today')
})
