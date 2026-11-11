// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'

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
vi.mock('../src/renderer/src/nav/TopBar', () => ({ BusinessTile: () => null, TopBar: () => null }))
vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: () => null }))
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
    connections: { list: resolved([]) }, profile: { get: resolved({ name: 'Person' }) },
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
afterEach(() => { if (root) act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals() })
it('opens a sidebar project in its business and renders its board', async () => {
  await start()
  const button = container.querySelector('.rail-project-head')
  expect(button?.textContent).toContain('PerkOS')
  await act(async () => { button.click() })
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

it('opens a sidebar chat from another business before its project is current', async () => {
  await start()
  expect(container.querySelector('[data-board="p"]')).toBeNull()
  await act(async () => { container.querySelector('[aria-label="Expand Runtime"]').click() })
  expect(setActive).not.toHaveBeenCalled()
  await act(async () => { container.querySelector('.rail-thread').click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
it('opens the expanded board in its own business', async () => {
  await start()
  await act(async () => { container.querySelector('[aria-label="Expand Runtime"]').click() })
  const board = [...container.querySelectorAll('button')].find(button => button.textContent === 'Board')
  await act(async () => { board.click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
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
  await act(async () => { container.querySelector('.rail-project-head').click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
