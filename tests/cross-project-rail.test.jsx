// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'

vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: () => <main>Home</main> }))
vi.mock('../src/renderer/src/work/BoardMotion', () => ({
  BoardMotion: ({ children }) => children,
  BoardCardMotion: ({ children }) => <li>{children}</li>,
}))

const orgs = [{ id: 'north', name: 'North' }, { id: 'south', name: 'South' }]
const projects = orgs.map(({ id }) => ({ id: id + '-project', orgId: id, name: 'Delivery' }))
const tasks = projects.map(({ id, orgId }) => ({
  id: orgId + '-task', projectId: id, name: orgId + ' delivery', prompt: '', status: 'Backlog',
  code: orgId === 'north' ? 'TASK-1' : 'TASK-2', createdBy: 'person', createdOn: 'here', updatedAt: 1,
}))
const bots = orgs.map(({ id }) => ({ id: id + '-agent', orgId: id, name: id + ' agent', runtime: 'local' }))
const work = tasks.map(({ id, projectId }, index) => ({
  taskId: id, projectId, agentId: bots[index].id, state: 'working', text: '', startedAt: 1,
}))
let host, root, api

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const listeners = new Set()
  api = {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    nodes: { self: async () => ({ id: 'here', name: 'Workstation' }), list: async () => [] },
    bots: { list: async () => bots },
    runtimes: { list: async () => [] },
    connections: { list: async () => [] },
    folders: { info: async () => ({}) },
    profile: { get: async () => ({ name: 'You', introduced: true }) },
    orgs: { list: async () => ({ orgs, activeOrgId: 'north' }), setActive: vi.fn(async activeOrgId => {
      for (const listen of listeners) listen({ type: 'orgs', orgs, activeOrgId })
    }) },
    projects: {
      list: async () => projects,
      overview: async () => projects.map(({ id, ...project }) => ({
        ...project, projectId: id, threads: [], working: 0, waiting: 0, updatedAt: 0,
      })),
      sparky: { decisions: async () => ({ items: [] }), history: async () => [] },
      chat: { history: async () => [] },
      git: { status: async () => undefined },
    },
    tasks: {
      work: async () => work,
      snapshot: vi.fn(async projectId => ({ type: 'tasks', projectId, tasks: tasks.filter(task => task.projectId === projectId) })),
    },
    checks: { list: async () => [] },
    chats: { live: async () => [], history: async () => [] },
    brakes: { get: async () => ({ stopped: false }) },
    coordination: { get: async () => ({ messages: [] }) },
    home: { summary: async () => ({ projects: [], chats: [], agents: [], actions: [], review: [] }) },
  }
  vi.stubGlobal('perkos', api)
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

const rail = name => host.querySelector(`.rail-tab[aria-label="${name}"]`)
const click = element => act(async () => element.click())
const press = key => act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true })))
const select = index => host.querySelectorAll('.cross-project-filters select')[index]
const pick = (index, value) => act(async () => {
  select(index).value = value
  select(index).dispatchEvent(new Event('change', { bubbles: true }))
})
const taskLink = name => [...host.querySelectorAll('.cross-project-task-link')].find(link => link.textContent.endsWith(name))
const dialogTitle = () => host.querySelector('[role="dialog"] h2')?.textContent

it('opens both global pages and restores their independent filters after opening another business’s task', async () => {
  expect(host.querySelector('.app').dataset.railMinimized).toBe('true')
  await click(host.querySelector('.rail-toggle'))
  await click(rail('My tasks'))
  expect(rail('My tasks').closest('.rail-tabs-home')).toBeTruthy()
  expect(rail('My tasks').getAttribute('aria-current')).toBe('page')
  expect(host.querySelector('.app').dataset.railExpanded).toBe('false')
  expect(taskLink('north delivery')).toBeTruthy()
  expect(taskLink('south delivery')).toBeTruthy()
  expect([...select(0).options].map(option => option.textContent)).toEqual([
    'All projects', 'Delivery · North', 'Delivery · South',
  ])
  await pick(0, 'south-project')
  await pick(1, 'here')
  expect(taskLink('north delivery')).toBeUndefined()

  await press('8')
  expect(rail('My agents’ work').closest('.rail-tabs-home')).toBeTruthy()
  expect(rail('My agents’ work').getAttribute('aria-current')).toBe('page')
  expect([select(0).value, select(1).value]).toEqual(['', ''])
  expect(taskLink('north delivery')).toBeTruthy()
  expect(taskLink('south delivery')).toBeTruthy()
  await pick(0, 'north-project')
  expect(taskLink('south delivery')).toBeUndefined()

  await press('7')
  expect([select(0).value, select(1).value]).toEqual(['south-project', 'here'])
  await click(taskLink('south delivery'))
  expect(api.orgs.setActive).toHaveBeenCalledWith('south')
  expect(host.querySelector('.rail-group').getAttribute('aria-label')).toBe('South')
  expect(dialogTitle()).toBe('TASK-2 · south delivery')
  await click(rail('My agents’ work'))
  expect([select(0).value, select(1).value]).toEqual(['north-project', ''])
  await click(taskLink('north delivery'))
  expect(api.orgs.setActive).toHaveBeenLastCalledWith('north')
  expect(dialogTitle()).toBe('TASK-1 · north delivery')
  await click(rail('My tasks'))
  expect([select(0).value, select(1).value]).toEqual(['south-project', 'here'])
  await click(taskLink('south delivery'))
  expect(dialogTitle()).toBe('TASK-2 · south delivery')
})

it.each([['2', 'Projects'], ['3', 'Agents'], ['4', 'Nodes']])('keeps shortcut %s for %s', async (key, label) => {
  await press('7')
  await press(key)
  expect(host.querySelector('.rail-tab[aria-current="page"]').title).toMatch(new RegExp('^' + label + ' '))
  expect(host.querySelector('.cross-project-view')).toBeNull()
})
