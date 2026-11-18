// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectsView } from '../src/renderer/src/work/ProjectsView'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

let root
let container
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

const here = [{ id: 'p1', orgId: 'o1', name: 'Cafe site', goal: 'Guests can book a table.', createdAt: 1, updatedAt: 2 }]
const chip = (nodeId, name, offline = false) => ({ nodeId, name, short: name, state: 'idle', offline, orgId: 'o1' })
const there = { projectId: 'p2', orgId: 'o1', name: 'Launch day', working: true, waiting: 0, nodes: [chip('studio', 'Studio \u00b7 4f60a52 \u00b7 Updating to 66d3146')], threads: [], updatedAt: 3 }
const away = { projectId: 'p3', orgId: 'o1', name: 'Old site', working: false, waiting: 0, nodes: [chip('attic', 'Attic', true)], threads: [], updatedAt: 1 }

it('lists this computer\'s projects, and under them the ones that live only on other computers', async () => {
  const opened = vi.fn(); const openedThere = vi.fn()
  await act(async () => { root.render(<ProjectsView projects={here} progress={undefined} org={{ id: 'o1', name: 'Cafe' }} bots={[]} elsewhere={[there, away]} onOpen={opened} onOpenElsewhere={openedThere} onNew={() => {}} />) })
  const cards = [...container.querySelectorAll('.project-card')]
  expect(cards.map(card => card.querySelector('.project-card-name').textContent)).toEqual(['Cafe site', 'Launch day', 'Old site'])
  // The ones elsewhere say where they live and what happens there; this computer has no board for them.
  const section = container.querySelector('.overview-elsewhere')
  expect(section.querySelector('h2').textContent).toBe('On your other computers')
  expect([...section.querySelectorAll('.project-card-where')].map(each => each.textContent)).toEqual(['Studio', 'Attic · offline'])
  expect([...section.querySelectorAll('.project-card-stats')].map(each => each.textContent)).toEqual(['Working now', 'Nothing running'])
  await act(async () => { cards[1].click() })
  expect(openedThere).toHaveBeenCalledExactlyOnceWith(there)
  expect(opened).not.toHaveBeenCalled()
  await act(async () => { cards[0].click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1')
})

it('shows no such section when every project lives here', async () => {
  await act(async () => { root.render(<ProjectsView projects={here} progress={undefined} org={{ id: 'o1', name: 'Cafe' }} bots={[]} elsewhere={[]} onOpen={() => {}} onOpenElsewhere={() => {}} onNew={() => {}} />) })
  expect(container.querySelector('.overview-elsewhere')).toBeNull()
  expect(container.querySelectorAll('.project-card')).toHaveLength(1)
})

it('says on a project\'s card that it waits for the person or works, wherever that happens', async () => {
  const two = [...here, { id: 'p5', orgId: 'o1', name: 'Menu', goal: '', createdAt: 1, updatedAt: 1 }]
  const progress = [{ projectId: 'p5', orgId: 'o1', name: 'Menu', total: 3, done: 1, doneToday: 1, review: 0, working: 1, agentIds: [], at: 1 }]
  await act(async () => { root.render(<ProjectsView projects={two} progress={progress} org={{ id: 'o1', name: 'Cafe' }} bots={[]} states={{ p1: { waiting: 2, waitingSince: Date.now() - 3 * 60 * 60_000, working: true }, p5: { waiting: 0, working: true } }} onOpen={() => {}} onNew={() => {}} />) })
  const stats = name => [...[...container.querySelectorAll('.project-card')].find(card => card.querySelector('.project-card-name').textContent === name).querySelectorAll('.project-card-stats > span')].map(each => each.textContent)
  // An agent asks for something on some computer, and one is at work beyond this computer's board.
  expect(stats('Cafe site')).toEqual(['No tasks yet', '2 need you · 3 h', 'Working now'])
  // The board here already says it works: it is not said twice.
  expect(stats('Menu')).toEqual(['1 of 3 done +1 today', '1 in progress'])
})

it('points at the projects of other businesses that wait for the person', async () => {
  const openedIn = vi.fn()
  await act(async () => { root.render(<ProjectsView projects={here} progress={undefined} org={{ id: 'o1', name: 'Cafe' }} bots={[]} waitingElsewhere={[{ projectId: 'p9', orgId: 'o2', name: 'Pitch deck', business: 'Agency' }]} onOpen={() => {}} onOpenIn={openedIn} onNew={() => {}} />) })
  const notice = container.querySelector('.overview-waiting')
  expect(notice.textContent).toContain('Waiting for you in your other businesses')
  expect(notice.querySelector('button').textContent).toBe('Pitch deckAgency')
  await act(async () => { notice.querySelector('button').click() })
  expect(openedIn).toHaveBeenCalledExactlyOnceWith('p9', 'o2')
})

