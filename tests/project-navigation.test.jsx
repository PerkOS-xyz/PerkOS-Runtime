// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SparkyModelNotice } from '../src/renderer/src/chat/SparkyRecovery'
import { App } from '../src/renderer/src/App'
import { Conversation } from '../src/renderer/src/chat/Conversation'
import { projectChatId, sparkyChatId } from '../src/shared/chats'
import { OnDevice } from '../src/renderer/src/remote/device'
import { useProjectsAcrossNodes } from '../src/renderer/src/work/useProjectsAcrossNodes'
import { UserMenu } from '../src/renderer/src/settings/UserMenu'
import { SettingsView } from '../src/renderer/src/settings/SettingsView'

vi.mock('../src/renderer/src/BotDialog', () => ({ BotDialog: ({ bot, onSaved }) => <button data-save-agent onClick={() => onSaved(bot ?? { id: 'new', name: 'New' })}>save</button> }))
vi.mock('../src/renderer/src/agents/AgentsView', () => ({ AgentsView: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))
vi.mock('../src/renderer/src/chat/Conversation', async importOriginal => ({
  AnswerText: (await importOriginal()).AnswerText,
  Conversation: vi.fn(({ speaker, history, live }) => <><div data-conversation={speaker.id}>{history.map(message => message.content).join(' | ')}</div><output data-live={live?.text} /></>),
}))
vi.mock('../src/renderer/src/chat/FolderPath', () => ({ folderInfo: async () => ({}), chooseFolder: () => null, FolderPathField: () => null }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/settings/SettingsView', () => ({ SettingsView: vi.fn(({ tab }) => <i data-settings={tab} />) }))
vi.mock('../src/renderer/src/settings/UserMenu', () => ({ UserMenu: vi.fn(() => null) }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/welcome/SetupWizard', () => ({ SetupWizard: ({ onBack }) => <button data-every-way onClick={onBack}>every way</button> }))
vi.mock('../src/renderer/src/welcome/ModelStep', () => ({ ModelStep: ({ onDone, onOthers, onBack }) => <><button data-model data-first-run={String(onBack !== undefined)} onClick={onDone}>model</button><button data-others onClick={onOthers}>others</button><button data-model-back onClick={onBack}>back</button></> }))
vi.mock('../src/renderer/src/welcome/NamesStep', () => ({ NamesStep: ({ onDone, start }) => <button data-names data-start={start} onClick={() => onDone({ name: 'Person', introduced: true })}>names</button> }))
vi.mock('../src/renderer/src/nav/TopBar', async importOriginal => {
  const { TopBar } = await importOriginal()
  return { BusinessTile: () => null, TopBar: props => projectQuestions !== undefined ? <TopBar {...props} /> : <>
    <button data-open-sparky onClick={props.onSparky}>Sparky</button>
    {props.onProjectSettings && <button data-project-menu-settings onClick={props.onProjectSettings}>Project settings</button>}
  </> }
})
// Home, as the way in to a project of any business: by the business it is listed under, right or stale.
vi.mock('../src/renderer/src/home/HomeView', () => ({ HomeView: ({ onOpenProject, onOpenChat, onNewAgent, onOpenNodes, firstDay, modelProblem, sparkyRecovery, history }) => <><button data-home-node onClick={() => onOpenNodes('studio')}>Mac Studio</button><button type="button" data-home-agent data-first-day={String(firstDay)} onClick={onNewAgent}>agent</button>{modelProblem && <SparkyModelNotice problem={modelProblem} controls={sparkyRecovery} />}{['perkos', 'stale'].map(orgId => <button key={orgId} type="button" data-home-open={orgId} onClick={() => onOpenProject('p', orgId)}>open</button>)}{[['mia', 'perkos'], ['lost', 'closed']].map(([id, orgId]) => <button key={id} type="button" data-home-chat={id} onClick={() => onOpenChat(id, orgId)}>chat</button>)}<output data-home-history>{history.map(message => message.content).join(' | ')}</output></> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ BusinessDialog: () => null, ProjectDialog: () => null, STATUSES: ['Backlog', 'In progress', 'Review', 'Done'] }))
vi.mock('../src/renderer/src/work/ProjectBoard', async importOriginal => {
  const { ProjectBoard } = await importOriginal()
  return { ProjectBoard: props => {
    if (projectQuestions !== undefined) return <ProjectBoard {...props} />
    const { project, tasks, chat, desk, focusSetting } = props
    boardRenders++
    return <div data-board={project.id} data-unread={desk?.chatUnread} data-chat-view={desk?.ask?.open ?? "sparky"} data-setting={focusSetting} data-tasks={tasks.map(task => task.name).join(',')}>{project.name}{desk?.ask !== undefined && chat}{desk?.ask?.open === 'sparky' && desk.sparky}</div>
  } }
})
vi.mock('../src/renderer/src/work/ProjectChat', () => ({ ProjectChat: ({ history, live, notice, answering }) => <>
  <div data-project-history data-sparky-answering={answering('sparky')}>{history.map(message => message.content).join(' | ')}</div>
  <output data-live={live?.text} data-status={live?.status} data-tool={live?.tools?.[0]?.state} data-approval={live?.approvals?.[0]?.state} />
  <div data-project-notice>{notice}</div>
</> }))
// The Projects page, as the app hands it its business and the projects that live only on other computers.
vi.mock('../src/renderer/src/work/ProjectsView', () => ({ ProjectsView: ({ org, projects, elsewhere = [], onOpenElsewhere }) => <div data-projects-page data-org={org?.id ?? ''} data-count={projects.length}>{elsewhere.map(item => <button key={item.projectId} type="button" data-elsewhere={item.projectId} onClick={() => onOpenElsewhere(item)}>{item.name}</button>)}</div> }))
vi.mock('../src/renderer/src/nodes/NodesView', () => ({ NodesView: ({ focus }) => <div data-node-focus={focus?.nodeId} /> }))
vi.mock('../src/renderer/src/nodes/NodeChat', () => ({ NodeChat: ({ bot }) => <div data-node-chat={bot.id} /> }))
vi.mock('../src/renderer/src/nodes/useNodes', () => ({ useNodes: () => ({ nodes: linked.nodes, teams: linked.teams }) }))
vi.mock('../src/renderer/src/work/RemoteProjectChat', async importOriginal => {
  const { RemoteProjectChat } = await importOriginal()
  return { RemoteProjectChat: props => <div data-remote-project-chat><RemoteProjectChat {...props} /></div> }
})
vi.mock('../src/renderer/src/work/useProjectsAcrossNodes', () => ({ useProjectsAcrossNodes: vi.fn(() => ({ projects: [{ projectId: 'p', orgId: 'perkos', name: 'Runtime', nodes: [{ nodeId: undefined, name: 'Mac', short: 'Mac', orgId: 'perkos', state: 'idle' }], threads: [{ chatId: 'chat', title: 'Agent chat', botId: 'agent', state: 'idle', at: 1 }], working: false, waiting: 0, ...joined.overrides }], localName: 'Mac' })) }))

const joined = vi.hoisted(() => ({ overrides: {} }))
/** The linked computers and what each last said of its agents. */
const linked = vi.hoisted(() => ({ nodes: [], teams: {} }))
const fullAccessDisclosure = 'With Full access this agent can read any file of this user on this computer, your notes included.'

let root
let boardRenders = 0
let liveOf = async () => []
let container
/** What the core says of the person: older cores say nothing about having been asked. */
let profileSays = { name: 'Person' }
/** The agents on this computer. */
let team = []
/** The projects on this computer, of every business. */
let ownProjects = [{ id: 'p', orgId: 'perkos', name: 'Runtime' }]
let projectQuestions
let projectTasks = []
/** What Home's summary says, a moment after the app shows. */
let homeSummary = { projects: [] }
/** What this computer can think with. */
let thinksWith = [{ id: 'test', models: [{ id: 'model' }], state: 'ready' }]
/** How this computer answers when asked for an agent's messages; none by default. */
let historyOf = async () => []
let listeners
let setActive
async function start(saved, unknown = false, { readBoard, ...overrides } = {}, welcomeVersion, onDevice = false) {
  joined.overrides = overrides
  boardRenders = 0
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const storage = new Map()
  vi.stubGlobal('localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) })
  if (saved) localStorage.setItem('perkos.updateProject', JSON.stringify(saved))
  listeners = []
  const resolved = value => vi.fn(async () => value)
  const tasksFor = id => projectTasks.filter(task => task.projectId === id)
  setActive = vi.fn(async id => {
    if (unknown) throw new Error('Unknown business')
    listeners.forEach(fn => fn({ type: 'orgs', orgs: [{ id: 'perkos', name: 'PerkOS' }], activeOrgId: id }))
  })
  window.perkos = {
    bots: { list: resolved(team) },
    runtimes: { list: resolved(thinksWith), refresh: resolved([]) },
    connections: { list: resolved([]) }, profile: { get: resolved(profileSays) },
    orgs: { list: resolved({ orgs: [{ id: 'default', name: 'My business' }, { id: 'perkos', name: 'PerkOS' }], activeOrgId: 'default' }), setActive },
    projects: { list: resolved(ownProjects), overview: vi.fn(async () => [{ projectId: 'p', orgId: 'perkos', name: 'Runtime', working: 3, waiting: 0, updatedAt: 1, threads: [] }]), chat: { history: resolved([]) } },
    tasks: { work: resolved([]), snapshot: readBoard ?? (async projectId => ({ type: 'tasks', projectId, tasks: tasksFor(projectId) })) }, checks: { list: resolved([]) },
    chats: { live: vi.fn(() => liveOf()), history: vi.fn(id => historyOf(id)), folder: resolved(undefined), access: resolved('ask') }, home: { summary: resolved(homeSummary) },
    folders: { info: resolved({}) },
    brakes: { get: resolved({ stopped: false }) },
    nodes: { self: resolved({ id: 'here', name: 'Mac', version: welcomeVersion ?? 'test' }), list: resolved([]), watchLoad: resolved(undefined) },
    usage: { report: resolved({ today: [], week: { agents: [], models: [], days: [] }, cooling: [] }) },
    health: { report: resolved({ computers: [], problems: [] }), disk: resolved([]) },
    logs: { queryAll: resolved({ entries: [], computers: [] }) },
    onEvent: fn => { listeners.push(fn); return () => { listeners = listeners.filter(listener => listener !== fn) } },
  }
  if (projectQuestions !== undefined) {
    window.perkos.projects.sparky = { history: resolved([]) }
    window.perkos.tasks.list = async id => tasksFor(id)
    window.perkos.plans = { get: resolved(undefined) }
    window.perkos.inbox = { proposals: resolved([]) }
    window.perkos.coordination = { get: async id => ({ messages: projectQuestions.get(id) ?? [] }) }
  }
  container = document.createElement('div')
  root = createRoot(container)
  await act(async () => { root.render(onDevice ? <OnDevice.Provider value><App /></OnDevice.Provider> : <App />) })
  if (welcomeVersion === undefined) await act(async () => { vi.advanceTimersByTime(10001) })
}
afterEach(() => { if (root) act(() => root.unmount()); root = undefined; liveOf = async () => []; profileSays = { name: 'Person' }; team = []; ownProjects = [{ id: 'p', orgId: 'perkos', name: 'Runtime' }]; homeSummary = { projects: [] }; thinksWith = [{ id: 'test', models: [{ id: 'model' }], state: 'ready' }]; historyOf = async () => []; linked.nodes = []; linked.teams = {}; vi.useRealTimers(); vi.unstubAllGlobals() })
it('reports initialization before the first interactive desktop view', async () => {
  const confirmStartup = vi.fn(interactive => {
    if (interactive) expect(container.querySelector('[data-home-agent]')).not.toBeNull()
  })
  vi.stubGlobal('runtimeLifecycle', { confirmStartup, onQuit: () => () => {}, answer: () => {} })
  await start()
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(confirmStartup.mock.calls).toEqual([[false], [true]])
})

it('replaces a revised Home card in its original transcript position', async () => {
  team = [{ id: 'sparky', name: 'Sparky', avatar: 'sparky', runtime: 'test', model: 'model' }]
  const original = { id: 'proposal', role: 'assistant', at: 1, content: 'Gift shop did not reply.' }
  historyOf = async () => [original, { id: 'later', role: 'assistant', at: 2, content: 'Later answer.' }]
  await start()
  const history = () => container.querySelector('[data-home-history]').textContent
  expect(history()).toBe('Gift shop did not reply. | Later answer.')
  await act(async () => {
    const message = { ...original, content: 'Retry for Gift shop completed.' }
    listeners.forEach(fn => fn({ type: 'turn/revised', botId: 'sparky', chatId: 'sparky', turnId: original.id, message }))
  })
  expect(history()).toBe('Retry for Gift shop completed. | Later answer.')
})

it('coalesces Home summary invalidations until ten seconds after the previous read', async () => {
  await start()
  const summary = window.perkos.home.summary
  summary.mockClear()
  act(() => listeners.forEach(fn => fn({ type: 'runtimes', runtimes: thinksWith })))
  await act(async () => { vi.advanceTimersByTime(9_999) })
  expect(summary).not.toHaveBeenCalled()
  act(() => listeners.forEach(fn => fn({ type: 'runtimes', runtimes: thinksWith })))
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(summary).toHaveBeenCalledTimes(1)
})

it('keeps the welcome open through playback and the fade when a clip starts late', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  try {
    await start(undefined, false, {}, '0.0.42')
    const video = container.querySelector('.hero video')
    expect(video.src).toContain('sparky-splash-01-halo-arena.mp4')
    act(() => vi.advanceTimersByTime(3000))
    act(() => video.dispatchEvent(new Event('playing')))
    act(() => vi.advanceTimersByTime(7917))
    expect(container.querySelector('.hero video')).toBe(video)
    act(() => video.dispatchEvent(new Event('ended')))
    act(() => vi.advanceTimersByTime(799))
    expect(container.querySelector('.hero-team').dataset.splash).toBe('fading')
    act(() => vi.advanceTimersByTime(1))
    expect(container.querySelector('.hero')).toBeNull()
    expect(container.querySelector('[data-home-agent]')).not.toBeNull()
  } finally {
    play.mockRestore()
  }
})

it('rechecks sign-ins on window focus and removes the listener when unmounted', async () => {
  await start()
  const refresh = window.perkos.runtimes.refresh
  refresh.mockClear()
  await act(async () => { vi.advanceTimersByTime(10 * 60_000) })
  expect(refresh).not.toHaveBeenCalled()
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(refresh).toHaveBeenCalledOnce()
  refresh.mockRejectedValueOnce(new Error('Core disconnected'))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(refresh).toHaveBeenCalledTimes(2)
  act(() => root.unmount())
  root = undefined
  window.dispatchEvent(new Event('focus'))
  expect(refresh).toHaveBeenCalledTimes(2)
})

it('patches the open board and requests a full snapshot after a revision gap', async () => {
  const original = { id: 'task', projectId: 'p', name: 'Draft', createdAt: 1 }
  const snapshot = (revision, task) => ({ type: 'tasks', version: 1, projectId: 'p', revision, tasks: [task] })
  const read = vi.fn(async () => snapshot(1, original))
  await start(undefined, false, { readBoard: read })
  expect(read).toHaveBeenCalledExactlyOnceWith('p')
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  const board = () => container.querySelector('[data-board="p"]').dataset.tasks
  expect(board()).toBe('Draft')

  const publish = revision => act(async () => {
    listeners.forEach(fn => fn({ type: 'tasks/delta', version: 1, projectId: 'p', revision, added: [], removed: [], changed: [{ id: 'task', fields: { name: 'Renamed' }, unset: [] }] }))
  })
  await publish(2)
  expect(board()).toBe('Renamed')
  expect(read).toHaveBeenCalledTimes(1)

  read.mockResolvedValueOnce(snapshot(4, { ...original, name: 'Caught up' }))
  await publish(4)
  expect(board()).toBe('Caught up')
  expect(read).toHaveBeenCalledTimes(2)

  // A host restart resets its revision counter while this window stays open.
  const restarted = { ...snapshot(0, { ...original, name: 'Restarted' }), epoch: 'new-boot' }
  read.mockResolvedValueOnce(restarted)
  await act(async () => {
    listeners.forEach(fn => fn(restarted))
  })
  expect(board()).toBe('Restarted')
  await act(async () => {
    listeners.forEach(fn => fn({ type: 'tasks/delta', version: 1, epoch: 'new-boot', projectId: 'p', revision: 1, added: [], removed: [], changed: [{ id: 'task', fields: { name: 'After restart' }, unset: [] }] }))
  })
  expect(board()).toBe('After restart')

  // A delta can arrive before the new boot's full snapshot during recovery.
  read.mockResolvedValueOnce({ ...snapshot(0, { ...original, name: 'Recovered restart' }), epoch: 'another-boot' })
  await act(async () => {
    listeners.forEach(fn => fn({ type: 'tasks/delta', version: 1, epoch: 'another-boot', projectId: 'p', revision: 1, added: [], removed: [], changed: [] }))
  })
  expect(board()).toBe('Recovered restart')
  expect(read).toHaveBeenCalledTimes(4)
})

it('asks a new computer for its names once, before the app, and never asks a paired phone or browser', async () => {
  profileSays = { name: 'Person', introduced: false }
  await start()
  // The welcome is over and a model is ready: the question comes first, and the app waits behind it.
  expect(container.querySelector('[data-names]')).not.toBeNull()
  expect(container.querySelector('[data-names]').dataset.start).toBe('you')
  expect(container.querySelector('.app')).toBeNull()
  await act(async () => { container.querySelector('[data-names]').click() })
  expect(container.querySelector('[data-names]')).toBeNull()
  // Then Sparky says how he will think, with every other way one press away and a way back from there.
  expect(container.querySelector('[data-model]')).not.toBeNull()
  expect(container.querySelector('.app')).toBeNull()
  // It is the third question of the first run: it leads back to the second, the computer's, and on again.
  expect(container.querySelector('[data-model]').dataset.firstRun).toBe('true')
  await act(async () => { container.querySelector('[data-model-back]').click() })
  expect(container.querySelector('[data-model]')).toBeNull()
  expect(container.querySelector('[data-names]').dataset.start).toBe('computer')
  await act(async () => { container.querySelector('[data-names]').click() })
  expect(container.querySelector('[data-model]').dataset.firstRun).toBe('true')
  await act(async () => { container.querySelector('[data-others]').click() })
  expect(container.querySelector('[data-every-way]')).not.toBeNull()
  expect(container.querySelector('[data-model]')).toBeNull()
  await act(async () => { container.querySelector('[data-every-way]').click() })
  await act(async () => { container.querySelector('[data-model]').click() })
  expect(container.querySelector('[data-model]')).toBeNull()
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
it('opens on Home with no model, where Sparky says what he lacks and how to give it to him', async () => {
  const sparky = { id: 'sparky', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'builtin', model: '', instructions: '', createdAt: 1 }
  const local = (download) => ({ id: 'builtin', state: 'needs-setup', models: [], actions: [], builtin: { computer: { memoryGb: 32 }, busy: download !== undefined, models: [{ id: 'small', label: 'Small', sizeGb: 2.7, haveGb: download === undefined ? 0 : 1.15, fitsMemory: true, fitsDisk: true, ...(download === undefined ? {} : { download }) }] } })
  team = [sparky]
  thinksWith = [local()]
  await start()
  // No screen stands in the way: the app is open, and Home says it.
  expect(container.querySelector('.app')).not.toBeNull()
  expect(container.querySelector('[data-model]')).toBeNull()
  expect(container.querySelector('.home-model button').textContent).toBe('Choose how I think')
  // From there the setup opens on what Sparky recommends, and going on returns to the app.
  await act(async () => { container.querySelector('.home-model button').click() })
  expect(container.querySelector('[data-model]')).not.toBeNull()
  // Opened from the app it stands alone: it is no third question, and has no question to lead back to.
  expect(container.querySelector('[data-model]').dataset.firstRun).toBe('false')
  await act(async () => { container.querySelector('[data-model]').click() })
  expect(container.querySelector('.app')).not.toBeNull()
  // While his model downloads, Home says how far it is.
  await act(async () => { listeners.forEach(fn => fn({ type: 'runtimes', runtimes: [local({ state: 'running' })] })) })
  expect(container.querySelector('.home-model').textContent).toContain('42%')
  // With a model that answers, Home says nothing about it.
  await act(async () => { listeners.forEach(fn => fn({ type: 'runtimes', runtimes: [{ ...local(), state: 'ready' }] })) })
  expect(container.querySelector('.home-model')).toBeNull()

  // A paired phone or browser is told the same, without the way to choose: that is done at the computer.
  act(() => root.unmount())
  thinksWith = [local()]
  root = createRoot(container)
  await act(async () => { root.render(<OnDevice.Provider value><App /></OnDevice.Provider>) })
  await act(async () => { vi.advanceTimersByTime(10001) })
  expect(container.querySelector('.home-model').textContent).toContain('on the computer running Sparky')
  expect(container.querySelector('.home-model button')).toBeNull()

  // His subscription is only busy: Home names what he waits for, with the way to choose another still there.
  act(() => root.unmount())
  team = [{ ...sparky, runtime: 'claude-code' }]
  thinksWith = [local(), { id: 'claude-code', label: 'Claude Code', state: 'busy', subscription: true, models: [], actions: [], detail: 'Back at 3:40 PM.' }]
  root = undefined
  await start()
  expect(container.querySelector('.home-model').textContent).toContain('I am waiting for Claude Code to be ready again.')
  await act(async () => { container.querySelector('.home-model button').click() })
  expect(container.querySelector('[data-settings]').dataset.settings).toBe('models')
  team = [sparky]
})
it('counts the model as the third question only during the first run, not when the setup is opened again', async () => {
  const sparky = { id: 'sparky', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'builtin', model: '', instructions: '', createdAt: 1 }
  team = [sparky]
  thinksWith = [{ id: 'builtin', state: 'needs-setup', models: [], actions: [], builtin: { computer: { memoryGb: 32 }, busy: false, models: [] } }]
  profileSays = { name: 'Person', introduced: false }
  await start()
  await act(async () => { container.querySelector('[data-names]').click() })
  expect(container.querySelector('[data-model]').dataset.firstRun).toBe('true')
  // Skipped: the app opens, and the first run is over.
  await act(async () => { container.querySelector('[data-model]').click() })
  expect(container.querySelector('.app')).not.toBeNull()
  // The same question, opened again from Home in the same visit, stands alone.
  await act(async () => { container.querySelector('.home-model button').click() })
  expect(container.querySelector('[data-model]').dataset.firstRun).toBe('false')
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
it('opens the project in the startup address once', async () => {
  const address = location.href
  try {
    window.history.replaceState(null, '', '?project=p')
    await start()
    expect(container.querySelector('[data-board="p"]')).not.toBeNull()
    expect(setActive).not.toHaveBeenCalled()

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', metaKey: true })))
    await act(async () => listeners.forEach(fn => fn({ type: 'projects', projects: [...ownProjects] })))
    expect(container.querySelector('[data-home-agent]')).not.toBeNull()
    expect(container.querySelector('[data-board]')).toBeNull()
  } finally {
    window.history.replaceState(null, '', address)
  }
})
it.each([true, false])('uses a window-local business only with a startup project (%s)', async local => {
  const address = location.href
  ownProjects.push({ id: 'other', orgId: 'default', name: 'Other' })
  const go = key => act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true })))
  const business = () => container.querySelector('[data-projects-page]').dataset.org
  try {
    window.history.replaceState(null, '', local ? '?project=other' : location.pathname)
    await start()
    if (local) expect(container.querySelector('[data-board="other"]')).not.toBeNull()
    await go('1')
    await act(async () => container.querySelector('[data-home-open="perkos"]').click())
    if (local) expect(setActive).not.toHaveBeenCalled()
    else expect(setActive).toHaveBeenCalledWith('perkos')
    expect(container.querySelector('[data-board="p"]')).not.toBeNull()
    await go('2')
    expect(business()).toBe('perkos')

    await publish({ type: 'orgs', orgs: [{ id: 'default', name: 'My business' }, { id: 'perkos', name: 'PerkOS' }], activeOrgId: 'default' })
    expect(business()).toBe(local ? 'perkos' : 'default')
  } finally {
    window.history.replaceState(null, '', address)
  }
})
it('starts on Home when the startup address names an unknown project', async () => {
  const address = location.href
  try {
    window.history.replaceState(null, '', '?project=unknown')
    await start({ id: 'p', orgId: 'perkos' })
    expect(container.querySelector('[data-home-agent]')).not.toBeNull()
    expect(container.querySelector('[data-board]')).toBeNull()
  } finally {
    window.history.replaceState(null, '', address)
  }
})
it('starts on Home when the startup address requests Home despite a saved project', async () => {
  const address = location.href
  try {
    window.history.replaceState(null, '', '?home=1')
    await start({ id: 'p', orgId: 'perkos' })
    expect(container.querySelector('[data-home-agent]')).not.toBeNull()
    expect(container.querySelector('[data-board]')).toBeNull()
    expect(setActive).not.toHaveBeenCalled()
  } finally {
    window.history.replaceState(null, '', address)
  }
})
it('restores and persists the last project business when the startup address has no query', async () => {
  expect(location.search).toBe('')
  await start({ id: 'p', orgId: 'perkos' })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})
it('keeps waiting alerts in the top-bar bell and opens the picked project’s notifications', async () => {
  homeSummary = { projects: [], review: [] }
  ownProjects = Array.from({ length: 16 }, (_, index) => ({
    id: 'project-' + index, orgId: index === 15 ? 'perkos' : 'default', name: 'Project ' + index, goal: '',
  }))
  const target = ownProjects[15]
  const question = (id, text) => ({ id, text, to: 'person', from: 'here', fromName: 'Sparky', ts: 1 })
  projectQuestions = new Map(ownProjects.map(({ id, name }) => [id, [question(id, 'Question for ' + name)]]))
  try {
    await start()
    await publish(...ownProjects.map(({ id, name }) => ({ type: 'work/notice', projectId: id, text: 'Waiting for you in ' + name, announce: true })))

    const bell = () => container.querySelector('.topbar .project-notifications-button')
    const openPanel = () => container.querySelector('.topbar [role="dialog"]')
    expect(container.querySelector('[data-home-agent]')).not.toBeNull()
    expect(container.querySelector('.work-notice')).toBeNull()
    expect(bell().getAttribute('aria-label')).toBe('16 items need you')
    expect(bell().textContent).toBe('16')

    const notice = question('new', 'Choose a release')
    const messages = [...projectQuestions.get(target.id), notice]
    projectQuestions.set(target.id, messages)
    await publish(
      { type: 'coordination', projectId: target.id, messages },
      { type: 'task/milestone', projectId: target.id, messageId: notice.id, milestone: 'question', reason: notice.text, at: 2 },
    )
    expect(container.querySelector('.toast').textContent).toContain(notice.text)
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(container.querySelector('.toast')).toBeNull()
    expect(bell().getAttribute('aria-label')).toBe('17 items need you')

    await act(async () => container.querySelector('[aria-label="Inbox, 17 items"]').click())
    expect(container.querySelector('.inbox-view').textContent).toContain(notice.text)
    expect(container.querySelector('.work-notice')).toBeNull()
    await act(async () => bell().click())
    expect(openPanel().getAttribute('aria-label')).toBe('Notifications across projects')
    const rows = [...openPanel().querySelectorAll('.project-notifications-row')]
    expect(rows).toHaveLength(16)
    const row = rows.find(button => button.querySelector('strong').textContent === target.name)
    expect(row.querySelector('.sparky-notes-count').textContent).toBe('2')
    expect(row.textContent).toContain(notice.text)

    await act(async () => row.click())
    expect(setActive).toHaveBeenCalledWith(target.orgId)
    expect(container.querySelector('.project-head').textContent).toContain(target.name)
    expect(container.querySelector('.project-head .project-notifications-button')).toBeNull()
    expect(container.querySelector('.work-notice')).toBeNull()
    expect(bell().getAttribute('aria-label')).toBe('2 items need you')
    expect(bell().getAttribute('aria-expanded')).toBe('true')
    expect(openPanel().getAttribute('aria-label')).toBe('Project notifications')
    expect(openPanel().textContent).toContain(notice.text)
  } finally {
    projectQuestions = undefined
  }
})

it('counts a computer alert once above project alerts and opens Nodes from it', async () => {
  homeSummary = { projects: [], review: [] }
  ownProjects = ['Runtime', 'Desk', 'Tools'].map((name, index) => ({
    id: 'project-' + index, orgId: 'perkos', name, goal: '',
  }))
  const target = ownProjects[0]
  const task = {
    id: 'task-3', code: 'TASK-3', projectId: target.id, name: 'Plan the release', prompt: '',
    status: 'Backlog', priority: 'Normal', createdAt: 1, updatedAt: 1,
  }
  const computerText = 'The last update on Omarchy - MacBook Pro failed at npm install.'
  const projectText = 'Which release should go first?'
  const question = (id, text) => ({ id, text, kind: 'question', to: 'person', from: 'here', fromName: 'Sparky', ts: 1 })
  projectTasks = [task]
  projectQuestions = new Map(ownProjects.map(({ id }) => [id, [question('computer-' + id, computerText)]]))
  projectQuestions.get(target.id).push({ ...question('release', projectText), taskId: task.id })
  try {
    await start()
    const bell = () => container.querySelector('.topbar .project-notifications-button')
    const panel = () => container.querySelector('.topbar [role="dialog"]')
    expect(bell().textContent).toBe('2')
    expect(bell().getAttribute('aria-label')).toBe('2 items need you')
    expect(container.querySelector('[aria-label="Inbox, 4 items"]')).not.toBeNull()

    await act(async () => bell().click())
    const groups = panel().querySelector('.project-notifications-list').children
    expect([...groups].map(group => group.querySelector('strong').textContent)).toEqual(['Computers', target.name])
    const computers = groups[0].querySelector('[aria-label="Computers"]')
    const rows = computers.querySelectorAll('button')
    expect([...rows].map(row => row.textContent)).toEqual([computerText])
    expect([...groups[1].querySelectorAll('.project-notifications-row-alert')].map(row => row.textContent))
      .toEqual([`TASK-3 · ${projectText}`])

    await act(async () => rows[0].click())
    expect(container.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Nodes')
    expect(bell().getAttribute('aria-expanded')).toBe('false')
    await act(async () => bell().click())
    await act(async () => panel().querySelector('.project-notifications-list > li:last-child > button').click())
    expect(panel().getAttribute('aria-label')).toBe('Project notifications')
    expect(bell().textContent).toBe('2')
    expect(panel().querySelector('.sparky-note-headline').textContent).toBe('The last update on Omarchy - MacBook Pro failed at npm install')
    expect(panel().textContent).toContain(projectText)
  } finally {
    projectQuestions = undefined
    projectTasks = []
  }
})

it.each([false, true])('shows live disk warnings in the bell with project open = %s', async (inProject) => {
  // Home is read at once now, so the top bar gets a whole summary.
  homeSummary = { projects: [], review: [] }
  projectQuestions = new Map()
  try {
    await start(inProject ? { id: 'p', orgId: 'perkos' } : undefined)
    const bell = () => container.querySelector('.topbar .project-notifications-button')
    const text = 'Mini is low on disk space with 22 GB free. PerkOS files use 12 GB.'
    await publish({ type: 'health/disk', alerts: [{ nodeId: 'mini', level: 'warning', text }] })
    expect(bell().textContent).toBe('1')
    await act(async () => bell().click())
    expect(container.querySelector('[aria-label="Computers"]').textContent).toContain(text)
    await publish({ type: 'health/disk', alerts: [] })
    expect(bell().textContent).toBe('')
  } finally { projectQuestions = undefined }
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
it('opens a project that lives only on another computer without leaving the open business', async () => {
  // It carries that computer's own business, which this one does not have.
  await start(undefined, false, { projectId: 'r', orgId: 'remote-org', nodes: [{ nodeId: 'studio', name: 'Studio', short: 'Studio', orgId: 'remote-org', state: 'idle', offline: false }] })
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true })) })
  const page = () => container.querySelector('[data-projects-page]')
  expect(page().dataset.org).toBe('default')
  await act(async () => { container.querySelector('[data-elsewhere="r"]').click() })
  expect(setActive).not.toHaveBeenCalled()
  // Back on all projects: still the same business, with its projects.
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true })) })
  expect(page().dataset.org).toBe('default')
})
it('opens the board again from the open project\'s own row in the sidebar', async () => {
  await start()
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  setActive.mockClear()
  await act(async () => { container.querySelector('.rail-project-head').click() })
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
  // The row has no control that does nothing: it is always open.
  expect(container.querySelector('.rail-project-expand')).toBeNull()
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
it('puts the picked agent back when Chat is left and opened again', async () => {
  historyOf = async id => said(`${id} says`)
  await openChat()
  await act(async () => { chatRows()[2].click() })
  await act(async () => {})
  expect(shown().textContent).toBe('mia says')
  // Away from Chat the window holds an agent of the open business again, not the one of another business.
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '4', metaKey: true })) })
  await act(async () => {})
  expect(container.querySelector('.chats-pane')).toBeNull()
  expect(window.perkos.chats.history.mock.calls.at(-1)[0]).toBe('sparky')
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '5', metaKey: true })) })
  await act(async () => {})
  expect(shown().dataset.conversation).toBe('mia')
  expect(shown().textContent).toBe('mia says')
  expect(chatRows()[2].getAttribute('aria-current')).toBe('true')
})
it('tells Home it is the first day while there is no project, here or on a linked computer', async () => {
  const firstDay = () => container.querySelector('[data-home-agent]').dataset.firstDay
  // A project of any business on this computer: not the first day, whatever business is open.
  await start()
  expect(firstDay()).toBe('false')
  act(() => root.unmount())
  // No project on this computer, and none on a linked one.
  ownProjects = []
  await start()
  expect(firstDay()).toBe('true')
  // The first project ends it at once.
  await act(async () => { listeners.forEach(fn => fn({ type: 'projects', projects: [{ id: 'new', orgId: 'default', name: 'Site' }] })) })
  expect(firstDay()).toBe('false')
  // It is a state, not a date: with the last project gone it is the first day again.
  await act(async () => { listeners.forEach(fn => fn({ type: 'projects', projects: [] })) })
  expect(firstDay()).toBe('true')
  act(() => root.unmount())
  // The list could not be read at launch and came back empty: Home's summary, which holds the projects, corrects it.
  homeSummary = { projects: [{ projectId: 'p', orgId: 'perkos', name: 'Runtime' }] }
  await start()
  await act(async () => { vi.advanceTimersByTime(400) })
  expect(firstDay()).toBe('false')
  act(() => root.unmount())
  homeSummary = { projects: [] }
  // No project on this computer, but one that lives on a linked computer: the work is there.
  await start(undefined, false, { projectId: 'r', orgId: 'remote-org', nodes: [{ nodeId: 'studio', name: 'Studio', short: 'Studio', orgId: 'remote-org', state: 'idle', offline: false }] })
  expect(firstDay()).toBe('false')
})

it('opens the form for a new agent from Home, and that agent\'s chat once it is saved', async () => {
  await start()
  expect(container.querySelector('[data-save-agent]')).toBeNull()
  await act(async () => { container.querySelector('[data-home-agent]').click() })
  expect(container.querySelector('[data-save-agent]')).not.toBeNull()
  await act(async () => { container.querySelector('[data-save-agent]').click() })
  await act(async () => {})
  expect(container.querySelector('[data-save-agent]')).toBeNull()
  // Home gave way to the new agent's own chat.
  expect(container.querySelector('[data-home-agent]')).toBeNull()
})

it('opens an agent of another business from Home on that agent, before the core has answered', async () => {
  team = [agent('sparky', 'Sparky', { role: '', avatar: 'sparky' }), agent('ada', 'Ada', { orgId: 'default' }), agent('mia', 'Mia', { orgId: 'perkos' })]
  // The core refuses the switch here and sends no news of it: the window still opens Mia in her business.
  await start(undefined, true)
  await act(async () => { container.querySelector('[data-home-chat="mia"]').click() })
  await act(async () => {})
  expect(setActive).toHaveBeenCalledExactlyOnceWith('perkos')
  expect(container.querySelector('.chats-pane')).toBeNull()
  expect(container.querySelector('[data-conversation]').dataset.conversation).toBe('mia')
  expect(container.querySelector('.stage h1').textContent).toBe('Mia')
})

it('shows the file and note disclosure when chat access changes to Full and hides it on Ask first', async () => {
  team = [agent('mia', 'Mia', { runtime: 'test', orgId: 'perkos' })]
  thinksWith = thinksWith.map(runtime => ({ ...runtime, label: 'Test runtime', where: 'On this computer', tools: true }))
  await start()
  window.perkos.chats.folder.mockResolvedValue('/work')
  window.perkos.chats.setAccess = vi.fn(async () => {})
  await act(async () => container.querySelector('[data-home-chat="mia"]').click())
  const accessSwitch = container.querySelector('.stage .access-switch')
  const [ask, full] = accessSwitch.querySelectorAll('button')
  expect(ask.getAttribute('aria-pressed')).toBe('true')
  expect(container.textContent).not.toContain(fullAccessDisclosure)
  await act(async () => full.click())
  expect(window.perkos.chats.setAccess).toHaveBeenLastCalledWith('mia', 'full')
  expect(full.getAttribute('aria-pressed')).toBe('true')
  expect(accessSwitch.nextElementSibling.textContent).toBe(fullAccessDisclosure)
  await act(async () => ask.click())
  expect(window.perkos.chats.setAccess).toHaveBeenLastCalledWith('mia', 'ask')
  expect(container.textContent).not.toContain(fullAccessDisclosure)
})

it.each([false, true])('keeps the agent chat microphone idle and shows the default Live preference on desktop (paired: %s)', async onDevice => {
  const actual = await vi.importActual('../src/renderer/src/chat/Conversation')
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const ready = vi.fn(async () => {})
  const startRecording = vi.fn(async () => 'recording')
  vi.stubGlobal('runtimeSpeech', { ready, start: startRecording })
  team = [agent('mia', 'Mia', { orgId: 'perkos' })]
  const mock = Conversation.getMockImplementation()
  Conversation.mockImplementation(actual.Conversation)
  try {
    await start(undefined, false, {}, undefined, onDevice)
    await act(async () => { container.querySelector('[data-home-chat="mia"]').click() })
    expect(container.querySelector('.stage h1').textContent).toBe('Mia')
    const dictate = container.querySelector('.stage button[aria-label="Dictate"]')
    expect(dictate?.getAttribute('aria-pressed')).toBe('false')
    const live = container.querySelector('.stage button[aria-label="Live conversation"]')
    expect(live?.getAttribute('aria-pressed')).toBe(onDevice ? undefined : 'true')
    expect(ready).not.toHaveBeenCalled()
    expect(startRecording).not.toHaveBeenCalled()
  } finally {
    Conversation.mockImplementation(mock)
  }
})

it('opens an agent whose business this computer does not have in Chat, without switching business', async () => {
  team = [agent('sparky', 'Sparky', { role: '', avatar: 'sparky' }), agent('lost', 'Orphan', { orgId: 'closed' })]
  await start()
  await act(async () => { container.querySelector('[data-home-chat="lost"]').click() })
  await act(async () => {})
  expect(setActive).not.toHaveBeenCalled()
  expect(container.querySelector('.rail-group').getAttribute('aria-label')).toBe('My business')
  expect(container.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Chat')
  expect(shown().dataset.conversation).toBe('lost')
  expect(chatRows().find(row => row.getAttribute('aria-current') === 'true').textContent).toContain('Orphan')
})
it('keeps an agent of a linked computer picked while that computer does not list it, shows it again when it does, and lets go once it is unlinked', async () => {
  const zed = agent('zed', 'Zed')
  linked.nodes = [{ id: 'studio', name: 'Studio', state: 'online' }]
  linked.teams = { studio: { bots: [zed], runtimes: [] } }
  await openChat()
  const row = () => chatRows().find(each => each.textContent.includes('Zed'))
  await act(async () => { row().click() })
  await act(async () => {})
  expect(container.querySelector('.chats-pane [data-node-chat]').dataset.nodeChat).toBe('zed')
  // The computer fails to say who its agents are: the row goes, the pick stays, and the page says why.
  linked.teams = { studio: { bots: [], runtimes: [] } }
  await act(async () => { listeners.forEach(fn => fn({ type: 'bots', bots: [...team] })) })
  await act(async () => {})
  expect(row()).toBeUndefined()
  expect(container.querySelector('.chats-pane [data-node-chat]')).toBeNull()
  expect(shown()).toBeNull()
  expect(container.querySelector('.chats-pane h2').textContent).toBe('That agent is not in reach')
  expect(chatRows().some(each => each.getAttribute('aria-current') === 'true')).toBe(false)
  // It answers again: the same conversation is back.
  linked.teams = { studio: { bots: [zed], runtimes: [] } }
  await act(async () => { listeners.forEach(fn => fn({ type: 'bots', bots: [...team] })) })
  await act(async () => {})
  expect(container.querySelector('.chats-pane [data-node-chat]').dataset.nodeChat).toBe('zed')
  expect(row().getAttribute('aria-current')).toBe('true')
  // The computer is unlinked: nothing is left to wait for, and the first of the list shows.
  linked.nodes = []
  linked.teams = {}
  await act(async () => { listeners.forEach(fn => fn({ type: 'bots', bots: [...team] })) })
  await act(async () => {})
  expect(container.querySelector('.chats-pane h2')).toBeNull()
  expect(shown().dataset.conversation).toBe('sparky')
  expect(chatRows()[0].getAttribute('aria-current')).toBe('true')
})
it('goes to Settings and to Sparky on Home when a menu of the app asks, and not during the first run', async () => {
  let go
  window.runtimeLifecycle = { onQuit: () => () => {}, answer: () => {}, onGo: listener => { go = listener; return () => {} } }
  const current = () => container.querySelector('.rail-tab[aria-current="page"]')?.textContent ?? ''
  try {
    await start()
    expect(current()).toContain('Home')
    await act(async () => { go('settings') })
    // Settings shows, on its first section, and it is no section of the sidebar.
    expect(container.querySelector('[data-settings="general"]')).not.toBeNull()
    expect(current()).toBe('')
    await act(async () => { go('help') })
    expect(container.querySelector('[data-settings]')).toBeNull()
    expect(current()).toContain('Home')
    await act(async () => { go('elsewhere') })
    expect(current()).toContain('Home')

    // Asked for while the welcome is still up, as right after the app starts: it opens once the app shows.
    act(() => root.unmount())
    root = createRoot(container)
    await act(async () => { root.render(<App />) })
    await act(async () => { go('settings') })
    expect(container.querySelector('[data-settings]')).toBeNull()
    await act(async () => { vi.advanceTimersByTime(10001) })
    expect(container.querySelector('[data-settings="general"]')).not.toBeNull()

    // The first run has no Settings to show yet: a menu asked for is left alone, and the app opens on Home after it.
    act(() => root.unmount()); root = undefined
    profileSays = { name: 'Person', introduced: false }
    await start()
    await act(async () => { go('settings') })
    expect(container.querySelector('[data-names]')).not.toBeNull()
    await act(async () => { container.querySelector('[data-names]').click() })
    await act(async () => { container.querySelector('[data-model]').click() })
    expect(container.querySelector('[data-settings]')).toBeNull()
    expect(current()).toContain('Home')
  } finally {
    delete window.runtimeLifecycle
  }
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
  await act(async () => { container.querySelector('[data-home-open="stale"]').click() })
  expect(setActive).toHaveBeenCalledWith('perkos')
  expect(container.querySelector('[data-board="p"]')).not.toBeNull()
})

const projectTurn = (type, fields = {}) => ({
  type: `turn/${type}`, chatId: projectChatId('p'), botId: 'sparky', turnId: 'reply', ...fields,
})
const publish = (...events) => act(async () => {
  for (const event of events) listeners.forEach(listener => listener(event))
})
const liveText = () => container.querySelector('output')?.dataset.live
const projectHistory = () => container.querySelector('[data-project-history]').textContent
const projectNotice = () => container.querySelector('[data-project-notice]').textContent

async function openProjectChat() {
  await act(async () => { container.querySelector('.rail-tab[title="Project chat"]').click() })
}

it('counts team and agent replies until Project chat opens from the sidebar', async () => {
  await start({ id: 'p', orgId: 'perkos' })
  const board = () => container.querySelector('[data-board="p"]')
  expect(board().dataset.chatView).toBe('sparky')
  await publish(
    projectTurn('done', { message: said('Team update')[0] }),
    projectTurn('done', { chatId: projectChatId('p', 'codex'), message: said('Agent update')[0] }),
    projectTurn('done', { chatId: sparkyChatId('p'), message: said('Private update')[0] }),
  )
  expect(board().dataset.unread).toBe('2')
  await openProjectChat()
  expect(board().dataset.chatView).toBe('chat')
  expect(board().dataset.unread).toBe('0')
  await publish(projectTurn('done', { message: said('Visible update')[0] }))
  expect(board().dataset.unread).toBe('0')
  window.perkos.projects.sparky = { history: vi.fn(async () => []), read: vi.fn(async () => {}) }
  window.perkos.coordination = { get: vi.fn(async () => ({ messages: [] })) }
  await act(async () => container.querySelector('.rail-project-body [title="Sparky"]').click())
  expect(board().dataset.chatView).toBe('sparky')
})

it('keeps a project reply streaming when another turn posts a note or fails', async () => {
  await start({ id: 'p', orgId: 'perkos' })
  await openProjectChat()
  await publish(projectTurn('start', { source: 'Local' }), projectTurn('text', { delta: 'Still ' }))
  await publish(projectTurn('done', { turnId: 'note', message: { ...said('Sparky posted a note')[0], source: 'Sparky' } }))
  expect(projectHistory()).toBe('Sparky posted a note')
  expect(liveText()).toBe('Still ')
  await publish(projectTurn('error', { turnId: 'unrelated', error: 'Stale error' }), projectTurn('text', { delta: 'answering' }))
  expect(liveText()).toBe('Still answering')
  expect(projectNotice()).toBe('')

  await publish(projectTurn('done', { message: said('Finished')[0] }))
  expect(projectHistory()).toBe('Sparky posted a note | Finished')
  expect(liveText()).toBeUndefined()
  await publish(projectTurn('start', { turnId: 'retry', source: 'Local' }), projectTurn('error', { turnId: 'retry', error: 'Retry failed' }))
  expect(projectNotice()).toBe('Retry failed')
  expect(liveText()).toBeUndefined()
})

it('keeps Sparky answering when a card carries the running turn id', async () => {
  team = [agent('sparky', 'Sparky', { avatar: 'sparky' })]
  await start({ id: 'p', orgId: 'perkos' })
  window.perkos.projects.sparky = { history: vi.fn(async () => []), read: vi.fn(async () => {}) }
  window.perkos.coordination = { get: vi.fn(async () => ({ messages: [] })) }
  await openProjectChat()
  await act(async () => { container.querySelector('[data-open-sparky]').click() })
  const turn = (type, fields) => projectTurn(type, { chatId: sparkyChatId('p'), ...fields })
  const panel = container.querySelector('.sparky-panel')
  const sparkyHistory = () => panel.querySelector('[data-conversation]').textContent
  const sparkyLive = () => panel.querySelector('output').dataset.live
  const answering = () => container.querySelector('[data-project-history]').dataset.sparkyAnswering

  await publish(turn('start', { source: 'Local' }), turn('text', { delta: 'Still ' }))
  expect(answering()).toBe('true')
  await publish(turn('done', {
    message: { ...said('Status card')[0], card: { kind: 'status', status: { at: 1, groups: [], merged: [], running: [] } } },
  }))
  expect(sparkyHistory()).toBe('Status card')
  expect(sparkyLive()).toBe('Still ')
  expect(answering()).toBe('true')

  await publish(turn('text', { delta: 'answering' }))
  expect(sparkyLive()).toBe('Still answering')
  await publish(turn('done', { message: said('Finished')[0] }))
  expect(sparkyHistory()).toBe('Status card | Finished')
  expect(sparkyLive()).toBeUndefined()
  expect(answering()).toBe('false')
})

it('streams chat updates and progress from three runs without rendering the board', async () => {
  const actual = await vi.importActual('../src/renderer/src/work/useProjectsAcrossNodes')
  await useProjectsAcrossNodes.withImplementation(actual.useProjectsAcrossNodes, async () => {
    await start({ id: 'p', orgId: 'perkos' })
    await openProjectChat()
    const runs = ['sparky', 'ada', 'mia'].map((agentId, index) => ({ taskId: `task-${index}`, projectId: 'p', agentId, state: 'working', text: '' }))
    await publish({ type: 'work', work: runs, assignmentsChanged: true }, projectTurn('start', { source: 'Local' }), projectTurn('start', { chatId: 'ada', turnId: 'other', source: 'Local' }))
    await act(async () => { vi.advanceTimersByTime(401) })
    const before = boardRenders
    const reads = window.perkos.projects.overview.mock.calls.length
    const live = () => container.querySelector('output').dataset
    for (let round = 1; round <= 25; round++) {
      const state = round % 2 === 0 ? 'done' : 'running'
      const approval = round % 2 === 0 ? 'allowed' : 'asking'
      await publish(
        projectTurn('text', { delta: '.' }),
        projectTurn('text', { turnId: 'stale', delta: 'wrong' }),
        projectTurn('text', { chatId: 'ada', turnId: 'other', delta: 'elsewhere' }),
        projectTurn('status', { text: `Step ${round}` }),
        projectTurn('tool', { tool: { id: 'tool', name: 'read', title: 'Read a file', state } }),
        projectTurn('approval', { approval: { id: 'approval', tool: 'read', reason: 'Read a file', state: approval } }),
        { type: 'work', assignmentsChanged: false, work: runs.map(run => ({ ...run, text: `Progress ${round}`, activityAt: round })) },
      )
      await act(async () => { vi.advanceTimersByTime(401) })
      expect(live().live).toBe('.'.repeat(round))
      expect(live().status).toBe(`Step ${round}`)
      expect(live().tool).toBe(state)
      expect(live().approval).toBe(approval)
      expect(boardRenders).toBe(before)
    }
    // A burst of approval changes refreshes the overview once per ten-second window.
    expect(window.perkos.projects.overview).toHaveBeenCalledTimes(reads + 1)
  })
})

it('seeds untouched chats without reviving a turn that ended before the snapshot arrived', async () => {
  let seed
  liveOf = () => new Promise(resolve => { seed = resolve })
  await start()
  await publish(projectTurn('done', { message: said('Already ended')[0] }))
  await act(async () => {
    seed([
      { chatId: projectChatId('p'), turnId: 'reply', botId: 'sparky', source: 'Local', text: 'Old reply', tools: [], approvals: [] },
      { chatId: projectChatId('p', 'agent'), turnId: 'restored', botId: 'agent', source: 'Local', text: 'Restored reply', tools: [], approvals: [] },
    ])
  })
  await act(async () => { container.querySelector('[data-home-open="perkos"]').click() })
  await openProjectChat()
  expect(liveText()).toBeUndefined()
  await act(async () => { container.querySelector('.rail-thread').click() })
  expect(liveText()).toBe('Restored reply')
})

it('passes the Home computer to Nodes', async () => {
  await start()
  await act(async () => { container.querySelector('[data-home-node]').click() })
  expect(container.querySelector('[data-node-focus]').dataset.nodeFocus).toBe('studio')
})

it('opens Activity from the sidebar and switches between the three reports', async () => {
  await start()
  const sidebar = [...container.querySelectorAll('#app-sidebar .rail-tab')].find(button => button.textContent === 'Activity')
  await act(async () => sidebar.click())
  expect(sidebar.getAttribute('aria-current')).toBe('page')
  expect(container.querySelector('main h1').textContent).toBe('Activity')
  expect(container.querySelector('.usage-days')).not.toBeNull()
  const sections = [...container.querySelectorAll('nav[aria-label="Activity sections"] button')]
  expect(sections.map(button => button.textContent)).toEqual(['Usage', 'Health', 'Logs'])
  await act(async () => sections[1].click())
  expect(container.querySelector('.health-computers')).not.toBeNull()
  await act(async () => sections[2].click())
  expect(window.perkos.logs.queryAll).toHaveBeenCalled()
  expect(container.querySelector('.logs-filters')).not.toBeNull()
  expect(container.querySelector('main select, main input[type="checkbox"]')).toBeNull()
})

it.each([
  ['usage', 'Usage'],
  ['health', 'Health'],
  ['logs', 'Logs'],
])('routes the former Settings target %s to Activity', async (target, label) => {
  await start()
  const [{ onSettings }] = UserMenu.mock.lastCall
  await act(async () => onSettings('models'))
  expect(container.querySelector('[data-settings]').dataset.settings).toBe('models')
  await act(async () => onSettings(target))
  expect(container.querySelector('main h1').textContent).toBe('Activity')
  expect(container.querySelector('nav[aria-label="Activity sections"] [aria-current="page"]').textContent).toBe(label)
  expect(container.querySelector('[data-settings]')).toBeNull()
})

it('applies the open project palette, restores the global palette on exit, and follows it for None', async () => {
  const theme = document.documentElement.dataset
  let go
  window.runtimeLifecycle = { onGo: listener => { go = listener; return () => {} } }
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  try {
    ownProjects = [{ ...ownProjects[0], theme: 'copper' }]
    await start()
    await import('../src/renderer/public/theme-start.js')
    window.perkosTheme.choose('ember-day')
    const press = key => act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true })))
    const open = async () => {
      await press('1')
      await act(async () => container.querySelector('[data-home-open="perkos"]').click())
      expect(theme.theme).toBe('copper')
    }
    for (const tab of ['1', '4', '3']) {
      await open()
      await press(tab)
      expect(theme.theme).toBe('ember-day')
    }
    await open()
    await act(async () => listeners.forEach(fn => fn({ type: 'projects', projects: [{ ...ownProjects[0], theme: 'rosewood' }] })))
    expect(theme.theme).toBe('rosewood')
    await act(async () => go('settings'))
    expect(container.querySelector('[data-settings]')).not.toBeNull()
    expect(theme.theme).toBe('ember-day')

    await act(async () => listeners.forEach(fn => fn({ type: 'projects', projects: [{ id: 'p', orgId: 'perkos', name: 'Runtime' }] })))
    await press('1')
    await act(async () => container.querySelector('[data-home-open="perkos"]').click())
    expect(container.querySelector('[data-board="p"]')).not.toBeNull()
    expect(theme.theme).toBe('ember-day')
    act(() => window.perkosTheme.choose('matrix'))
    expect(theme.theme).toBe('matrix')
  } finally {
    act(() => root.unmount())
    root = undefined
    delete window.perkosTheme
    delete window.runtimeLifecycle
    delete theme.theme
  }
})

const workFolderStatus = { path: '/data', defaultPath: '/data', available: true, disks: [] }
const workFolderRefusal = 'Do this in PerkOS Runtime on the computer itself, not from a browser or a phone.'
const workFolderAtWindow = "The work folder can be changed only at this computer's own window."

async function withComputerSettings({ workFolder = async () => workFolderStatus, chooseWorkFolder, onDevice = false }, check) {
  const { SettingsView: RealSettingsView } = await vi.importActual('../src/renderer/src/settings/SettingsView')
  let go
  vi.stubGlobal('runtimeLifecycle', { onGo: listener => { go = listener; return () => {} } })
  await SettingsView.withImplementation(RealSettingsView, async () => {
    await start(undefined, false, {}, undefined, onDevice)
    window.perkos.nodes.builderLimit = async () => 'auto'
    window.perkos.nodes.workFolder = workFolder
    window.perkos.nodes.chooseWorkFolder = chooseWorkFolder
    window.perkos.router = { takes: async () => true }
    await act(async () => go('settings'))
    const sections = container.querySelector('nav[aria-label="Settings sections"]')
    await act(async () => [...sections.querySelectorAll('button')].find(button => button.textContent === 'This computer').click())
    await check()
  })
}

function expectAccessLevels() {
  const accessLevels = container.querySelector('section[aria-labelledby="access-levels-title"]')
  expect(accessLevels.textContent).toContain('Ask first')
  expect(accessLevels.textContent).toContain(fullAccessDisclosure)
}

const builderLimit = () => container.querySelector('button[aria-label="Builder runs at once on this computer"]')
const workFolderDisk = () => container.querySelector('button[aria-label="Work folder disk"]')
const workFolderAlert = () => container.querySelector('.computer-load-settings [role="alert"]')

it('shows access levels and the current work folder in This computer settings', async () => {
  await withComputerSettings({}, () => {
    expectAccessLevels()
    expect(workFolderDisk().closest('.setting-row').textContent).toContain(workFolderStatus.path)
    expect(workFolderDisk().disabled).toBe(false)
    expect(workFolderAlert()).toBeNull()
  })
})

it.each([
  ['rejects', async () => { throw new Error(workFolderRefusal) }],
  ['throws synchronously', () => { throw new Error(workFolderRefusal) }],
])('keeps This computer settings usable when reading the work folder %s', async (_how, refuse) => {
  const workFolder = vi.fn(async () => workFolderStatus).mockImplementationOnce(refuse)
  await withComputerSettings({ workFolder }, async () => {
    expectAccessLevels()
    expect(builderLimit().textContent).toBe('Auto')
    expect(builderLimit().disabled).toBe(false)
    expect(workFolderAlert().textContent).toBe(workFolderAtWindow)
    expect(workFolderDisk()).toBeNull()

    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(workFolderAlert()).toBeNull()
    expect(workFolderDisk().closest('.setting-row').textContent).toContain(workFolderStatus.path)
  })
})

it('keeps This computer settings usable when choosing a work folder is refused', async () => {
  const chooseWorkFolder = vi.fn().mockRejectedValue(new Error(workFolderRefusal))
  await withComputerSettings({ chooseWorkFolder }, async () => {
    const choose = [...container.querySelectorAll('button')].find(button => button.textContent === 'Choose folder')
    await act(async () => choose.click())
    expect(chooseWorkFolder).toHaveBeenCalledExactlyOnceWith(workFolderStatus.path)
    expectAccessLevels()
    expect(builderLimit().textContent).toBe('Auto')
    expect(workFolderAlert().textContent).toBe(workFolderAtWindow)
    expect(workFolderDisk()).toBeNull()
  })
})

it('explains the work folder restriction without calling it from a paired device', async () => {
  const workFolder = vi.fn()
  await withComputerSettings({ onDevice: true, workFolder }, () => {
    expectAccessLevels()
    expect(container.textContent).toContain(workFolderAtWindow)
    expect(workFolderDisk()).toBeNull()
    expect(workFolder).not.toHaveBeenCalled()
  })
})

it('opens the same Themes page from the settings menu and Settings list', async () => {
  const { UserMenu: RealUserMenu } = await vi.importActual('../src/renderer/src/settings/UserMenu')
  const { SettingsView: RealSettingsView } = await vi.importActual('../src/renderer/src/settings/SettingsView')
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  await UserMenu.withImplementation(RealUserMenu, () => SettingsView.withImplementation(RealSettingsView, async () => {
    try {
      await start()
      await import('../src/renderer/public/theme-start.js?themes-page')
      const click = button => act(async () => button.click())
      const menu = () => container.querySelector('button[aria-haspopup="menu"][aria-label$=" · Settings"]')
      const item = name => [...container.querySelectorAll('[role="menuitem"]')].find(button => button.textContent === name)
      const heading = () => container.querySelector('main h1')?.textContent
      const matrix = () => container.querySelector('.theme-entry[aria-label="Matrix"] .theme-card')

      await click(menu())
      expect(item('General').nextElementSibling).toBe(item('Themes'))
      await click(item('Themes'))
      expect(heading()).toBe('Themes')
      await click(matrix())
      expect(document.documentElement.dataset.theme).toBe('matrix')

      await click(menu())
      await click(item('General'))
      expect(heading()).toBe('Settings')
      const sections = container.querySelector('nav[aria-label="Settings sections"]')
      await click([...sections.querySelectorAll('button')].find(button => button.textContent === 'Themes'))
      expect(heading()).toBe('Themes')
      expect(container.querySelector('nav[aria-label="Settings sections"]')).toBeNull()
      expect(matrix().getAttribute('aria-pressed')).toBe('true')
    } finally {
      act(() => root?.unmount())
      root = undefined
      delete window.perkosTheme
      delete document.documentElement.dataset.theme
      delete document.documentElement.dataset.themeScheme
      document.documentElement.removeAttribute('style')
    }
  }))
})

it('opens the manual from the user menu and the reporting chapter from Support', async () => {
  const { UserMenu: RealUserMenu } = await vi.importActual('../src/renderer/src/settings/UserMenu')
  await UserMenu.withImplementation(RealUserMenu, async () => {
    await start()
    window.perkos.support = { mine: async () => [] }
    const click = button => act(async () => button.click())
    const menu = () => container.querySelector('button[aria-haspopup="menu"][aria-label$=" · Settings"]')
    const item = name => [...container.querySelectorAll('[role="menuitem"]')].find(button => button.textContent === name)
    const topic = () => container.querySelector('.documentation-article h2')?.textContent

    await click(menu())
    await click(item('Documentation'))
    expect(topic()).toBe('Getting started')

    await click(menu())
    await click(item('Support'))
    const reportingGuide = [...container.querySelectorAll('button')].find(button => button.textContent === 'How to report')
    await click(reportingGuide)
    expect(topic()).toBe('Support')

    await click(menu())
    await click(item('Documentation'))
    expect(topic()).toBe('Getting started')
  })
})

it('routes the project menu to the current project’s settings', async () => {
  await start()
  expect(container.querySelector('[data-project-menu-settings]')).toBeNull()
  await act(async () => container.querySelector('[data-home-open="perkos"]').click())
  const board = container.querySelector('[data-board="p"]')
  await act(async () => container.querySelector('[data-project-menu-settings]').click())
  expect(container.querySelector('[data-board="p"]')).toBe(board)
  expect(board.dataset.setting).toBe('workspace')
})
