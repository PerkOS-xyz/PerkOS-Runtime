// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'

vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: () => <main>Home</main> }))

const orgs = [{ id: 'north', name: 'North' }, { id: 'south', name: 'South' }]
const projects = orgs.map(({ id }) => ({ id: id + '-project', orgId: id, name: id + ' delivery' }))
let host, root, done, setActive

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const listeners = new Set()
  const emit = event => { for (const listener of listeners) listener(event) }
  const messages = new Map(projects.map(({ id, orgId }, index) => [id, {
    id: orgId + '-question', kind: 'question', from: 'here', fromName: 'Workstation', to: 'person',
    text: 'Question for ' + orgId, ts: index + 1,
  }]))
  done = vi.fn(async (projectId, messageId) => {
    const message = messages.get(projectId)
    if (message?.id === messageId) message.ok = true
  })
  setActive = vi.fn(async activeOrgId => emit({ type: 'orgs', orgs, activeOrgId }))
  vi.stubGlobal('perkos', {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    nodes: { self: async () => ({ id: 'here', name: 'Workstation' }), list: async () => [] },
    bots: { list: async () => [] },
    runtimes: { list: async () => [] },
    connections: { list: async () => [] },
    folders: { info: async () => ({}) },
    profile: { get: async () => ({ name: 'You', introduced: true }) },
    orgs: { list: async () => ({ orgs, activeOrgId: 'north' }), setActive },
    projects: { list: async () => projects, overview: async () => [] },
    tasks: { work: async () => [], list: async () => [] },
    chats: { live: async () => [] },
    checks: { list: async () => [] },
    plans: { get: async () => undefined },
    inbox: { proposals: async () => [] },
    brakes: { get: async () => ({ stopped: false }) },
    coordination: { get: async id => ({ messages: [{ ...messages.get(id) }] }), done },
    home: { summary: async () => ({ projects: [], chats: [], agents: [], actions: [], review: [] }) },
  })
  localStorage.setItem('perkos.rail.minimized', '1')
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<App />))
  await act(async () => vi.advanceTimersByTimeAsync(10000))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})


const inboxButton = () => host.querySelector('.rail-tabs-home .rail-tab[aria-label^="Inbox,"]')
const badge = () => inboxButton().querySelector('.rail-inbox-count')
const click = element => act(async () => element.click())
const rowTitles = () => [...host.querySelectorAll('.inbox-list h2')].map(heading => heading.textContent)

it('shows the count in the icon rail before opening and opens Inbox with one click', async () => {
  expect(host.querySelector('.app').dataset.railMinimized).toBe('true')
  expect(inboxButton().previousElementSibling.textContent).toBe('Home')
  expect(inboxButton().getAttribute('aria-label')).toBe('Inbox, 2 pending decisions')
  expect(badge().textContent).toBe('2')
  expect(host.querySelector('.inbox-view')).toBeNull()

  await click(inboxButton())
  expect(inboxButton().getAttribute('aria-current')).toBe('page')
  expect(host.querySelector('.topbar-path [aria-current="page"]').textContent).toBe('Inbox')
  expect(rowTitles()).toEqual(['Question for south', 'Question for north'])
  expect(badge().textContent).toBe('2')
})

it('keeps both businesses in Inbox after switching business and updates the badge when a decision settles', async () => {
  // Apply the same event as a business change in another window.
  await act(async () => setActive('south'))
  expect(host.querySelector('.rail-group').getAttribute('aria-label')).toBe('South')
  await click(inboxButton())
  expect(rowTitles()).toEqual(['Question for south', 'Question for north'])

  const settle = [...host.querySelectorAll('.inbox-controls button')].find(button => button.textContent === 'Mark handled')
  await click(settle)
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(done).toHaveBeenCalledWith('south-project', 'south-question')
  expect(rowTitles()).toEqual(['Question for north'])
  expect(inboxButton().getAttribute('aria-label')).toBe('Inbox, 1 pending decision')
  expect(badge().textContent).toBe('1')

  await act(async () => setActive('north'))
  expect(host.querySelector('.rail-group').getAttribute('aria-label')).toBe('North')
  expect(rowTitles()).toEqual(['Question for north'])
})
