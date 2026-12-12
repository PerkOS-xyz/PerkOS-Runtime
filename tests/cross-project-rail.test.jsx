// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RailProjects } from '../src/renderer/src/work/RailProjects'
import { App } from '../src/renderer/src/App'
import { useSparkyUnread } from '../src/renderer/src/work/useSparkyDesk'
import { sparkyChatId } from '../src/shared/chats'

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
const bots = orgs.map(({ id }) => ({ id: id + '-agent', orgId: id, name: id + ' agent', role: 'builder', runtime: 'local' }))
const work = tasks.map(({ id, projectId }, index) => ({
  taskId: id, projectId, agentId: bots[index].id, state: 'working', text: '', startedAt: 1,
}))
let host, root, api, emit

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const listeners = new Set()
  emit = event => { for (const listener of listeners) listener(event) }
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

it('coalesces Sparky unread refreshes after replies within the ten-second window', async () => {
  const projectId = projects[0].id
  const unread = api.projects.sparky.unread = vi.fn(async () => ({ [projectId]: 1 }))
  function Probe() { return <output>{useSparkyUnread().unread[projectId]}</output> }
  await act(async () => root.render(<Probe />))
  expect(host.textContent).toBe('1')
  unread.mockResolvedValue({ [projectId]: 2 })
  await act(async () => {
    for (let count = 0; count < 10; count++) emit({ type: 'turn/done', chatId: sparkyChatId(projectId) })
    await vi.advanceTimersByTimeAsync(9_999)
  })
  expect(unread).toHaveBeenCalledOnce()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(unread).toHaveBeenCalledTimes(2)
  expect(host.textContent).toBe('2')
})

const destination = '/target/PerkOS/Projects/owner/repo'
const folderJob = { id: 'folder-job', destination, state: 'cloning', phase: 'Receiving objects', percent: 40 }
const studio = { nodeId: 'studio', orgId: 'north', name: 'Studio', short: 'Studio', state: 'idle', folderProvisioning: true, offline: false }
const folderRail = (chip = studio, tasks = []) => <RailProjects projects={[{
  projectId: 'north-project', orgId: 'north', name: 'Delivery', nodes: [chip],
  threads: [], working: false, waiting: 0, updatedAt: 0,
}]} tasks={tasks} openProjectId="north-project" nodes={[]} onAllProjects={vi.fn()} onBoard={vi.fn()}
  onOpenLocal={vi.fn()} onOpenRemote={vi.fn()} onAdopt={vi.fn()} />
const button = label => [...host.querySelectorAll('button')].find(element => element.textContent.trim() === label)
const pollFolderJob = () => act(async () => vi.advanceTimersByTimeAsync(10_000))

it('previews and confirms a checkout on the target, then shows progress, cancellation and offline status', async () => {
  let status
  const initialRead = Promise.withResolvers()
  api.nodes.call = vi.fn(async (_node, method) => {
    if (method === 'projects.folderJob') return status ?? initialRead.promise
    if (method === 'projects.folderPreview') return {
      status: 'confirm', consent: 'target-consent',
      proposal: { action: 'clone', destination, repository: { owner: 'owner', name: 'repo' } },
      volumes: [{ kind: 'shared', path: '/target', availableBytes: 3 * 1024 ** 3 }],
    }
    if (method === 'projects.folderStart') return (status = folderJob)
    if (method === 'projects.folderCancel') status = { ...folderJob, state: 'canceled' }
  })
  const render = offline => act(async () => root.render(folderRail({ ...studio, offline })))
  await render(false)
  await click(button('Preview checkout'))
  expect(host.textContent).toContain(destination)
  expect(host.textContent).toContain('3.0 GiB free')
  expect(api.nodes.call).not.toHaveBeenCalledWith('studio', 'projects.folderStart', expect.anything())
  await click(button('Clone on Studio'))
  expect(api.nodes.call).toHaveBeenCalledWith('studio', 'projects.folderStart', ['north-project', 'target-consent'])
  await act(async () => initialRead.resolve({ ...folderJob, state: 'failed', error: 'An older checkout failed.' }))
  expect(host.textContent).not.toContain('An older checkout failed.')
  expect(host.querySelector('progress').value).toBe(40)
  await click(button('Cancel setup'))
  expect(api.nodes.call).toHaveBeenCalledWith('studio', 'projects.folderCancel', ['north-project', 'folder-job'])
  const reads = () => api.nodes.call.mock.calls.filter(([, method]) => method === 'projects.folderJob').length
  expect(reads()).toBe(1)
  await act(async () => vi.advanceTimersByTimeAsync(9_999))
  expect(reads()).toBe(1)
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(reads()).toBe(2)
  expect(host.textContent).toContain('Canceled')
  await render(true)
  expect(host.textContent).toContain('Offline · Last reported canceled')
  expect(button('Preview checkout')).toBeUndefined()
})

it.each(['local', 'linked'])('pauses %s checkout reads while the window is hidden', async location => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const visibility = new Set()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => true,
    onWindowVisible(listener) {
      visibility.add(listener)
      return () => visibility.delete(listener)
    },
  })
  const show = visible => act(async () => { for (const notify of visibility) notify(visible) })
  const read = vi.fn().mockResolvedValue(folderJob)
  if (location === 'local') api.projects.folderJob = read
  else api.nodes.call = vi.fn((nodeId, method, args) => {
    expect([nodeId, method]).toEqual(['studio', 'projects.folderJob'])
    return read(...args)
  })
  const chip = location === 'local' ? { ...studio, nodeId: undefined } : studio
  await act(async () => root.render(folderRail(chip)))
  expect(read).toHaveBeenCalledExactlyOnceWith('north-project')
  expect(host.querySelector('progress').value).toBe(40)

  await show(false)
  read.mockResolvedValue({ ...folderJob, state: 'failed', error: 'Checkout ended while hidden.' })
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(read).toHaveBeenCalledTimes(1)
  expect(host.querySelector('progress').value).toBe(40)

  await show(true)
  expect(read).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('Checkout ended while hidden.')
  expect(button('Retry setup')).toBeDefined()

  const stale = Promise.withResolvers()
  read.mockReturnValueOnce(stale.promise)
  await pollFolderJob()
  expect(read).toHaveBeenCalledTimes(3)
  await show(false)
  await show(true)
  expect(read).toHaveBeenCalledTimes(3)
  const fresh = Promise.withResolvers()
  read.mockReturnValueOnce(fresh.promise)
  await act(async () => stale.resolve({ ...folderJob, phase: 'Stale hidden read' }))
  expect(read).toHaveBeenCalledTimes(4)
  expect(host.textContent).not.toContain('Stale hidden read')
  expect(host.textContent).toContain('Checkout ended while hidden.')
  await act(async () => fresh.resolve({ ...folderJob, state: 'canceled' }))
  expect(host.textContent).toContain('Canceled')

  await act(async () => root.render(null))
  expect(visibility.size).toBe(0)
  await show(false)
  await show(true)
  await pollFolderJob()
  expect(read).toHaveBeenCalledTimes(4)
})

it('restores progress when the rail reopens and requires fresh consent to reuse a checkout after GitHub sign-in', async () => {
  const blocked = 'Studio has no checked folder for this project. Choose it in the project’s Folders.'
  const heldTask = { ...tasks[0], waitNotice: blocked }
  const signIn = 'Sign in to GitHub on Studio with access to this repository, then try again.'
  let status = { ...folderJob, state: 'verifying', phase: undefined, percent: undefined }
  api.nodes.call = vi.fn(async (_node, method) => {
    if (method === 'projects.folderJob') return status
    if (method === 'projects.folderPreview') return {
      status: 'confirm', consent: 'reuse-consent',
      proposal: { action: 'reuse', destination, repository: { owner: 'owner', name: 'repo' } },
    }
    if (method === 'projects.folderStart') return (status = { ...status, state: 'verifying', error: undefined })
  })
  await act(async () => root.render(folderRail(studio, [heldTask])))
  expect(host.textContent).toContain(blocked)
  expect(host.textContent).toContain('Verifying')
  expect(host.querySelector('progress').hasAttribute('value')).toBe(false)

  await act(async () => root.render(null))
  status = { ...status, state: 'failed', error: signIn }
  await act(async () => root.render(folderRail(studio, [heldTask])))
  expect(host.textContent).toContain(signIn)

  await click(button('Retry setup'))
  expect(api.nodes.call).toHaveBeenCalledWith('studio', 'projects.folderPreview', ['north-project', destination])
  expect(api.nodes.call).not.toHaveBeenCalledWith('studio', 'projects.folderStart', expect.anything())
  expect(host.textContent).toContain(destination)
  await click(button('Use existing checkout'))
  expect(api.nodes.call).toHaveBeenCalledWith('studio', 'projects.folderStart', ['north-project', 'reuse-consent'])
  status = { ...status, state: 'ready' }
  await act(async () => root.render(folderRail({ ...studio, folderReady: true, folder: destination }, tasks)))
  await pollFolderJob()
  expect(host.querySelector('.rail-folder-setup').textContent).toContain('Ready' + destination)
  expect(host.textContent).not.toContain(blocked)
  expect(host.textContent).not.toContain(signIn)
  expect(button('Retry setup')).toBeUndefined()

  await act(async () => root.render(folderRail({ ...studio, offline: true, folderReady: true, folder: destination }, tasks)))
  expect(host.textContent).toContain('Offline · Last reported ready')
})
