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
const there = { projectId: 'p2', orgId: 'o1', name: 'Launch day', working: true, waiting: false, nodes: [chip('studio', 'Studio')], threads: [], updatedAt: 3 }
const away = { projectId: 'p3', orgId: 'o1', name: 'Old site', working: false, waiting: false, nodes: [chip('attic', 'Attic', true)], threads: [], updatedAt: 1 }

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
