// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { OnDevice } from '../src/renderer/src/remote/device'

vi.mock('../src/renderer/src/BotDialog', () => ({ BotDialog: () => null }))
vi.mock('../src/renderer/src/agents/AgentsView', () => ({ AgentsView: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: () => null }))
vi.mock('../src/renderer/src/chat/FolderPath', () => ({ folderInfo: async () => ({}), chooseFolder: () => null, FolderPathField: () => null }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/settings/SettingsView', () => ({ SettingsView: () => null }))
vi.mock('../src/renderer/src/settings/UserMenu', () => ({ UserMenu: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/welcome/SetupWizard', () => ({ SetupWizard: () => null }))
vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/NamesStep', () => ({ NamesStep: ({ onDone }) => <button data-names onClick={() => onDone({ name: 'Person', introduced: true })}>names</button> }))
vi.mock('../src/renderer/src/nav/TopBar', () => ({ BusinessTile: () => null, TopBar: () => null }))
// Home, as the way in to a project of any business: by the business it is listed under, right or stale.
vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: ({ onOpenProject }) => <>{['perkos', 'stale'].map(orgId => <button key={orgId} type="button" data-home-open={orgId} onClick={() => onOpenProject('p', orgId)}>open</button>)}</> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ BusinessDialog: () => null, ProjectDialog: () => null }))
vi.mock('../src/renderer/src/work/ProjectBoard', () => ({ ProjectBoard: ({ project }) => <div data-board={project.id}>{project.name}</div>, readChatHidden: () => true, saveChatHidden: () => null }))
vi.mock('../src/renderer/src/work/ProjectChat', () => ({ ProjectChat: () => null }))
vi.mock('../src/renderer/src/work/ProjectsView', () => ({ ProjectsView: () => null }))
vi.mock('../src/renderer/src/nodes/NodesView', () => ({ NodesView: () => null }))
vi.mock('../src/renderer/src/nodes/NodeChat', () => ({ NodeChat: () => null }))
vi.mock('../src/renderer/src/nodes/useNodes', () => ({ useNodes: () => ({ nodes: [], teams: {} }) }))
vi.mock('../src/renderer/src/work/RemoteProjectChat', () => ({ RemoteProjectChat: () => null }))
vi.mock('../src/renderer/src/work/useProjectsAcrossNodes', () => ({ useProjectsAcrossNodes: () => ({ projects: [{ projectId: 'p', orgId: 'perkos', name: 'Runtime', nodes: [{ nodeId: undefined, name: 'Mac', short: 'Mac', orgId: 'perkos', state: 'idle' }], threads: [{ chatId: 'chat', title: 'Agent chat', botId: 'agent', state: 'idle', at: 1 }], working: false, waiting: false, ...joined.overrides }], localName: 'Mac' }) }))

const joined = vi.hoisted(() => ({ overrides: {} }))

let root
let container
/** What the core says of the person: older cores say nothing about having been asked. */
let profileSays = { name: 'Person' }
let listeners
let setActive
async function start(saved, unknown = false, overrides = {}) {
  joined.overrides = overrides
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const storage = new Map()
  vi.stubGlobal('localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) })
  if (saved) localStorage.setItem('perkos.updateProject', JSON.stringify(saved))
  listeners = []
  const resolved = value => vi.fn(async () => value)
  setActive = vi.fn(async id => {
    if (unknown) throw new Error('Unknown business')
    listeners.forEach(fn => fn({ type: 'orgs', orgs: [{ id: 'perkos', name: 'PerkOS' }], activeOrgId: id }))
  })
  window.perkos = {
    bots: { list: resolved([]) },
    runtimes: { list: resolved([{ id: 'test', models: [{ id: 'model' }], state: 'ready' }]), refresh: resolved([]) },
    connections: { list: resolved([]) }, profile: { get: resolved(profileSays) },
    orgs: { list: resolved({ orgs: [{ id: 'default', name: 'My business' }, { id: 'perkos', name: 'PerkOS' }], activeOrgId: 'default' }), setActive },
    projects: { list: resolved([{ id: 'p', orgId: 'perkos', name: 'Runtime' }]), chat: { history: resolved([]) } },
    tasks: { work: resolved([]), list: resolved([]) }, checks: { list: resolved([]) },
    chats: { live: resolved([]) }, home: { summary: resolved({}) },
    folders: { info: resolved({}) },
    brakes: { get: resolved({ stopped: false }) },
    nodes: { self: resolved({ id: 'here', name: 'Mac', version: 'test' }) },
    onEvent: fn => { listeners.push(fn); return () => {} },
  }
  container = document.createElement('div')
  root = createRoot(container)
  await act(async () => { root.render(<App />) })
  await act(async () => { vi.advanceTimersByTime(10001) })
}
afterEach(() => { if (root) act(() => root.unmount()); root = undefined; profileSays = { name: 'Person' }; vi.useRealTimers(); vi.unstubAllGlobals() })
it('asks a new computer for its names once, before the app, and never asks a paired phone or browser', async () => {
  profileSays = { name: 'Person', introduced: false }
  await start()
  // The welcome is over and a model is ready: the question comes first, and the app waits behind it.
  expect(container.querySelector('[data-names]')).not.toBeNull()
  expect(container.querySelector('.app')).toBeNull()
  await act(async () => { container.querySelector('[data-names]').click() })
  expect(container.querySelector('[data-names]')).toBeNull()
  expect(container.querySelector('.app')).not.toBeNull()

  // The same page on a paired phone or browser: it does not sit at the computer, so it goes straight in.
  act(() => root.unmount())
  root = createRoot(container)
  await act(async () => { root.render(<OnDevice.Provider value><App /></OnDevice.Provider>) })
  await act(async () => { vi.advanceTimersByTime(10001) })
  expect(container.querySelector('[data-names]')).toBeNull()
  expect(container.querySelector('.app')).not.toBeNull()
})
it('does not ask a computer that was already asked, or one whose core says nothing about it', async () => {
  for (const profile of [{ name: 'Person', introduced: true }, { name: 'Person' }]) {
    profileSays = profile
    await start()
    expect(container.querySelector('[data-names]')).toBeNull()
    expect(container.querySelector('.app')).not.toBeNull()
    act(() => root.unmount()); root = undefined
  }
})
it('lists no project in the sidebar until one is open, then shows that one with the way back', async () => {
  await start()
  // On Home the sidebar holds no list of projects: they are on the Projects page.
  expect(container.querySelector('.rail-project')).toBeNull()
  expect(container.querySelector('.rail-projects-group')).toBeNull()
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  // Open: its own section, with its conversations and the way back to all projects.
  expect(container.querySelectorAll('.rail-project')).toHaveLength(1)
  expect(container.querySelector('.rail-project-head').textContent).toContain('Runtime')
  expect(container.querySelector('.rail-thread')).not.toBeNull()
  expect(container.querySelector('.rail-projects-group [aria-label="All projects"]')).not.toBeNull()
  // It lives only on this computer: no chip repeats the computer's name under it.
  expect(container.querySelector('.rail-project-chips')).toBeNull()
})
it('opens a project of another business from Home, in its business, and renders its board', async () => {
  await start()
  expect(container.querySelector('[data-board="p"]')).toBeNull()
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
  expect(JSON.parse(localStorage.getItem('perkos.updateProject')).orgId).toBe('perkos')
})
it('restores and persists the last project business on startup', async () => {
  await start({ id: 'p', orgId: 'perkos' })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
it('uses local ownership and shows the board when the business is unknown', async () => {
  await start({ id: 'p', orgId: 'stale' }, true)
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})

it('opens a conversation of the open project from its section in the sidebar', async () => {
  await start()
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  setActive.mockClear()
  await act(async () => { container.querySelector('.rail-thread').click() })
  // Already in its business: nothing is switched, and the board stays.
  expect(setActive).not.toHaveBeenCalled()
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
it('leaves the previous board after a business switch', async () => {
  await start({ id: 'p', orgId: 'perkos' })
  await act(async () => {
    listeners.forEach(fn => fn({ type: 'orgs', orgs: [], activeOrgId: 'default' }))
  })
  expect(container.querySelector('[data-board="p"]')).toBeNull()
})

it('opens a local board using local ownership when the joined business and nodes are stale', async () => {
  await start(undefined, true, { orgId: 'stale', nodes: [] })
  await act(async () => { container.querySelector('[data-home-open="stale"]').click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
