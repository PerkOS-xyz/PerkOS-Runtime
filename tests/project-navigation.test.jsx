// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { OnDevice } from '../src/renderer/src/remote/device'

vi.mock('../src/renderer/src/BotDialog', () => ({ BotDialog: ({ bot, onSaved }) => <button data-save-agent onClick={() => onSaved(bot ?? { id: 'new', name: 'New' })}>save</button> }))
vi.mock('../src/renderer/src/agents/AgentsView', () => ({ AgentsView: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ speaker, history }) => <div data-conversation={speaker.id}>{history.map(message => message.content).join(' | ')}</div> }))
vi.mock('../src/renderer/src/chat/FolderPath', () => ({ folderInfo: async () => ({}), chooseFolder: () => null, FolderPathField: () => null }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/settings/SettingsView', () => ({ SettingsView: () => null }))
vi.mock('../src/renderer/src/settings/UserMenu', () => ({ UserMenu: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/welcome/SetupWizard', () => ({ SetupWizard: () => null }))
vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/NamesStep', () => ({ NamesStep: ({ onDone }) => <button data-names onClick={() => onDone({ name: 'Person', introduced: true })}>names</button> }))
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
/** What the core says of the person: older cores say nothing about having been asked. */
let profileSays = { name: 'Person' }
/** The agents on this computer. */
let team = []
/** How this computer answers when asked for an agent's messages; none by default. */
let historyOf = async () => []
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
    bots: { list: resolved(team) },
    runtimes: { list: resolved([{ id: 'test', models: [{ id: 'model' }], state: 'ready' }]), refresh: resolved([]) },
    connections: { list: resolved([]) }, profile: { get: resolved(profileSays) },
    orgs: { list: resolved({ orgs: [{ id: 'default', name: 'My business' }, { id: 'perkos', name: 'PerkOS' }], activeOrgId: 'default' }), setActive },
    projects: { list: resolved([{ id: 'p', orgId: 'perkos', name: 'Runtime' }]), chat: { history: resolved([]) } },
    tasks: { work: resolved([]), list: resolved([]) }, checks: { list: resolved([]) },
    chats: { live: resolved([]), history: vi.fn(id => historyOf(id)), folder: resolved(undefined), access: resolved('ask') }, home: { summary: resolved({}) },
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
afterEach(() => { if (root) act(() => root.unmount()); root = undefined; profileSays = { name: 'Person' }; team = []; historyOf = async () => []; vi.useRealTimers(); vi.unstubAllGlobals() })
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
it('opens Chat on every agent of every business, with Sparky\'s conversation first, without switching business', async () => {
  const agent = (id, name, more = {}) => ({ id, name, role: 'builder', runtime: 'elsewhere', model: '', instructions: '', createdAt: 1, ...more })
  team = [agent('sparky', 'Sparky', { role: '', avatar: 'sparky' }), agent('ada', 'Ada', { orgId: 'default' }), agent('mia', 'Mia', { orgId: 'perkos' })]
  await start()
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '5', metaKey: true })) })
  await act(async () => {})
  const rows = () => [...container.querySelectorAll('.chats-row')]
  expect(rows().map(row => row.querySelector('.chats-row-name > span').textContent)).toEqual(['Sparky', 'Ada', 'Mia'])
  // Sparky's conversation shows first, and the sidebar marks Chat.
  expect(rows()[0].getAttribute('aria-current')).toBe('true')
  expect(container.querySelector('.chats-pane .stage h1').textContent).toBe('Sparky')
  expect(container.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Chat')
  // An agent of another business opens here too, and the open business stays the one it was.
  await act(async () => { rows()[2].click() })
  await act(async () => {})
  expect(container.querySelector('.chats-pane .stage h1').textContent).toBe('Mia')
  expect(rows()[2].getAttribute('aria-current')).toBe('true')
  expect(setActive).not.toHaveBeenCalled()
})
const agent = (id, name, more = {}) => ({ id, name, role: 'builder', runtime: 'elsewhere', model: '', instructions: '', createdAt: 1, ...more })
const said = (...lines) => lines.map((content, at) => ({ role: 'assistant', content, at }))
const chatRows = () => [...container.querySelectorAll('.chats-row')]
const shown = () => container.querySelector('.chats-pane [data-conversation]')
async function openChat() {
  team = [agent('sparky', 'Sparky', { role: '', avatar: 'sparky' }), agent('ada', 'Ada', { orgId: 'default' }), agent('mia', 'Mia', { orgId: 'perkos' })]
  await start()
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '5', metaKey: true })) })
  await act(async () => {})
}
it('keeps an agent of another business in Chat when the agents or projects change, and reads its messages once', async () => {
  historyOf = async id => said(`${id} one`, `${id} two`)
  await openChat()
  await act(async () => { chatRows()[2].click() })
  await act(async () => {})
  expect(shown().dataset.conversation).toBe('mia')
  expect(shown().textContent).toBe('mia one | mia two')
  const asked = () => window.perkos.chats.history.mock.calls.filter(call => call[0] === 'mia').length
  expect(asked()).toBe(1)
  // The open business is another one. Its agents and projects change: Mia stays, with her own messages.
  await act(async () => { listeners.forEach(fn => fn({ type: 'bots', bots: team })) })
  await act(async () => { listeners.forEach(fn => fn({ type: 'projects', projects: [] })) })
  await act(async () => {})
  expect(shown().dataset.conversation).toBe('mia')
  expect(shown().textContent).toBe('mia one | mia two')
  expect(chatRows()[2].getAttribute('aria-current')).toBe('true')
  expect(asked()).toBe(1)
  expect(setActive).not.toHaveBeenCalled()
})
it('shows only the messages of the agent picked in Chat, even when another agent\'s arrive late', async () => {
  const waiting = {}
  historyOf = id => id === 'sparky' ? Promise.resolve(said('sparky says')) : new Promise(resolve => { waiting[id] = resolve })
  await openChat()
  expect(shown().textContent).toBe('sparky says')
  // Two quick picks: Ada, then Mia, before either has answered. Sparky's messages are gone at once.
  await act(async () => { chatRows()[1].click() })
  expect(shown().dataset.conversation).toBe('ada')
  expect(shown().textContent).toBe('')
  await act(async () => { chatRows()[2].click() })
  expect(shown().dataset.conversation).toBe('mia')
  expect(shown().textContent).toBe('')
  // Mia's arrive first, Ada's after: Ada's are dropped.
  await act(async () => { waiting.mia(said('mia says')) })
  expect(shown().textContent).toBe('mia says')
  await act(async () => { waiting.ada(said('ada says')) })
  expect(shown().dataset.conversation).toBe('mia')
  expect(shown().textContent).toBe('mia says')
})
it('stays in Chat, on the same agent, after that agent is edited and saved from there', async () => {
  await openChat()
  await act(async () => { chatRows()[2].click() })
  await act(async () => {})
  const edit = [...container.querySelectorAll('.chats-pane button')].find(button => button.textContent === 'Edit')
  await act(async () => { edit.click() })
  await act(async () => { container.querySelector('[data-save-agent]').click() })
  await act(async () => {})
  expect(container.querySelector('[data-save-agent]')).toBeNull()
  expect(container.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Chat')
  expect(shown().dataset.conversation).toBe('mia')
  expect(chatRows()[2].getAttribute('aria-current')).toBe('true')
})
it('shows Chat under the sections of the open business, outside its group', async () => {
  await openChat()
  const tab = [...container.querySelectorAll('.rail-tab')].find(each => each.textContent.includes('Chat'))
  expect(tab.closest('.rail-group')).toBeNull()
  expect(tab.closest('.rail-tabs-after')).not.toBeNull()
  // In reading order it comes right after the business's own sections.
  const order = [...container.querySelectorAll('.rail-tab')].map(each => each.textContent.replace(/\W|\d/g, ''))
  expect(order.indexOf('Chat')).toBe(order.indexOf('Agents') + 1)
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
