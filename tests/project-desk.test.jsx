// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { OnDevice } from '../src/renderer/src/remote/device'
import { SparkyPanel } from '../src/renderer/src/work/SparkyPanel'
import { ProjectChat } from '../src/renderer/src/work/ProjectChat'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { Toasts } from '../src/renderer/src/Toasts'
import { readBoardOnScreen, subscribeBoardOnScreen } from '../src/renderer/src/work/board-on-screen'
import * as timestamps from '../src/renderer/src/chat/message-time'
import * as recap from '../src/shared/recap'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => <div>Knowledge content</div> }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/work/CodeView', () => ({ CodeView: ({ text, path }) => <pre aria-label={`Contents of ${path}`}>{text}</pre> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ STATUSES: ['Backlog', 'In progress', 'Review', 'Done'], TaskDialog: ({ task }) => <div role="dialog">{task?.name}</div> }))
vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))

const noop = () => {}
const project = { id: 'shop', name: 'Coffee shop', goal: 'Sell beans', folder: '/work/shop' }
const sparky = { id: 'sparky', name: 'Sparky', role: 'assistant', avatar: 'sparky' }
const agent = { id: 'codex', name: 'Codex', role: 'builder' }
const crews = [{ nodeId: 'studio', name: 'Studio', short: 'Studio', local: true, agents: [agent] }]
let host, root, api

function Desk({ shown = project, ask, unread = 0, chatUnread = 0, realChats = false, tasks = [], open, onOpened, maximized = false, onDevice = false }) {
  const [knowledge, setKnowledge] = useState(false)
  const [speaker, setSpeaker] = useState()
  return <OnDevice.Provider value={onDevice}><ProjectBoard project={shown} tasks={tasks} open={open} onOpened={onOpened} agents={[]} crews={crews} work={[]} onEdit={noop} maximized={maximized} onMaximized={noop}
    knowledge={knowledge} onToggleKnowledge={() => setKnowledge(open => !open)}
    chat={realChats ? <ProjectChat project={shown} sparky={sparky} team={[agent]} tasks={[]} work={[]} speaker={speaker}
      answering={() => false} history={[]} onSpeaker={setSpeaker} onSend={noop} onCleared={noop} /> : <div className="room">Team chat here</div>}
    desk={{ ask, unread, chatUnread, sparky: realChats
      ? <SparkyPanel project={shown} sparky={sparky} tasks={[]} computers={1} onNotice={noop} onRead={noop} />
      : <section className="sparky-panel">Sparky here</section> }} /></OnDevice.Provider>
}

const render = props => act(async () => root.render(<Desk {...props} />))
const click = element => act(async () => element.click())
const tab = (label, within = host) => [...within.querySelectorAll('[role="tab"]')].find(node => node.textContent === label)
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent === label || node.getAttribute('aria-label') === label)
const left = () => host.querySelector('.desk-left')
const right = () => host.querySelector('.desk-right')
const switchTo = label => [...right().querySelectorAll('.desk-chat-switch button')].find(node => node.firstChild.textContent === label)
const renderSparky = tasks => act(async () => root.render(<SparkyPanel project={project} sparky={sparky} tasks={tasks}
  computers={1} onRead={() => {}} onNotice={() => {}} sparkyRecovery={{ retry: () => {} }} />))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: noop, removeEventListener: noop })))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  api = {
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => noop,
    projects: {
      sparky: { history: async () => [] },
      git: { status: vi.fn().mockRejectedValue(new Error('not a repository')) },
      folder: vi.fn(async (_id, path) => (path === '' ? [{ name: 'src', path: 'src', kind: 'folder', size: 0 }, { name: 'README.md', path: 'README.md', kind: 'file', size: 7 }] : [{ name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 9 }])),
      file: vi.fn(async (_id, path) => ({ path, text: `# ${path}` })),
    },
  }
  vi.stubGlobal('perkos', api)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('renders Files only on Editor and keeps chat open across project tabs', async () => {
  await render()
  const chat = right()
  expect(chat.textContent).toContain('Sparky here')
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(left()).toBeNull()
  expect(api.projects.folder).not.toHaveBeenCalled()

  await click(tab('Editor'))
  expect(left().querySelector('.desk-side-title').textContent).toBe('Files')
  expect([...left().querySelectorAll('.desk-file')].map(node => node.textContent)).toEqual(['src', 'README.md'])
  expect(api.projects.folder).toHaveBeenCalledWith('shop', '')
  expect(right()).toBe(chat)
  // The header has no second way to the knowledge: the middle's switch is the one.
  expect([...host.querySelectorAll('.project-head button')].some(node => node.textContent === 'Knowledge')).toBe(false)

  // A file picked on the left opens, read only, in the editor in the middle.
  await click([...left().querySelectorAll('.desk-file')].find(node => node.textContent === 'src'))
  expect(api.projects.folder).toHaveBeenLastCalledWith('shop', 'src')
  await click([...left().querySelectorAll('.desk-file')].find(node => node.textContent === 'app.ts'))
  expect(tab('Editor').getAttribute('aria-selected')).toBe('true')
  expect(api.projects.file).toHaveBeenCalledWith('shop', 'src/app.ts')
  expect(host.querySelector('[aria-label="Contents of src/app.ts"]').textContent).toBe('# src/app.ts')
  expect(host.querySelector('.board-columns')).toBeNull()

  await click(tab('Knowledge'))
  expect(tab('Knowledge').getAttribute('aria-selected')).toBe('true')
  expect(host.textContent).toContain('Knowledge content')
  expect(left()).toBeNull()
  expect(right()).toBe(chat)
  await click(tab('Board'))
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(left()).toBeNull()
  expect(right()).toBe(chat)
})

it('shows project notices only when its board and right panel are out of view', async () => {
  const listeners = new Set()
  api.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function View({ showDesk = true }) {
    const onScreen = useSyncExternalStore(subscribeBoardOnScreen, readBoardOnScreen)
    return <>{showDesk && <Desk />}<Toasts onScreen={onScreen} onOpen={noop} /></>
  }
  const send = taskId => act(async () => {
    for (const listener of listeners) listener({
      type: 'task/milestone', milestone: 'merged', projectId: project.id, taskId,
      code: taskId, name: 'Count beans', at: 100,
    })
  })
  const notices = () => [...host.querySelectorAll('.toast strong')].map(node => node.textContent)

  await act(async () => root.render(<View />))
  await click(button('Hide the chat panel'))
  await send('SHOP-1')
  expect(notices()).toEqual([])

  await click(tab('Editor'))
  await send('SHOP-2')
  expect(notices()).toEqual(['SHOP-2 merged'])

  await click(button('Show chat'))
  await send('SHOP-3')
  expect(notices()).toEqual(['SHOP-2 merged'])

  await act(async () => root.render(<View showDesk={false} />))
  await send('SHOP-4')
  expect(notices()).toEqual(['SHOP-2 merged', 'SHOP-4 merged'])
})

const lastTask = { id: 'run', code: 'SHOP-7', projectId: 'shop', name: 'Count beans', status: 'Done', priority: 'Medium', createdAt: 0, updatedAt: 0 }
const proposal = {
  id: 'proposal', role: 'assistant', at: 304, content: 'Review the release checks',
  card: { kind: 'proposal', available: true, intro: '', rows: [{ label: 'Review the release checks', details: [] }] },
}
const pinnedProposal = () => host.querySelector('[aria-label="Pinned proposal"]')
const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

it('pages 2,000 saved project messages and leaves them settled across 50 board changes', async () => {
  vi.useFakeTimers()
  const business = { id: 'coffee', name: 'Coffee' }
  const shown = { ...project, orgId: business.id }
  const start = Date.UTC(2026, 10, 16)
  const messages = Array.from({ length: 2_000 }, (_, index) => ({
    id: `message-${index + 1}`, role: 'assistant', botId: agent.id, at: start + index,
    content: `Saved message ${index + 1}`,
  }))
  const history = vi.fn(async () => structuredClone(messages))
  const listeners = new Set()
  Object.assign(api, {
    onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    nodes: { self: async () => ({ id: 'studio', name: 'Studio' }), list: async () => [] },
    bots: { list: async () => [sparky, agent] },
    runtimes: { list: async () => [] },
    connections: { list: async () => [] },
    folders: { info: async () => ({}) },
    profile: { get: async () => ({ name: 'You', introduced: true }) },
    orgs: { list: async () => ({ orgs: [business], activeOrgId: business.id }), setActive: async () => {} },
    tasks: { work: async () => [], snapshot: async () => ({ type: 'tasks', projectId: shown.id, tasks: [] }) },
    checks: { list: async () => [] },
    chats: { live: async () => [], history: async () => [] },
    brakes: { get: async () => ({ stopped: false }) },
    home: { summary: async () => ({ projects: [], chats: [], agents: [], actions: [], review: [] }) },
  })
  Object.assign(api.projects, { list: async () => [shown], overview: async () => [], chat: { history } })
  localStorage.setItem('perkos.updateProject', JSON.stringify({ id: shown.id, orgId: business.id }))
  await act(async () => root.render(<App />))
  await advance(10_000)
  await click(switchTo('Project chat'))

  const transcript = () => right().querySelector('.room .transcript')
  const rows = () => [...transcript().querySelectorAll('.msg-row')]
  const initialRows = rows().length
  const initialNodes = host.querySelectorAll('*').length
  const formatTime = vi.spyOn(timestamps, 'messageTime')
  history.mockClear()
  const updateBoard = tasks => act(async () => {
    for (const listener of listeners) listener({ type: 'tasks', projectId: shown.id, tasks })
  })
  for (let change = 1; change <= 50; change++) {
    await updateBoard([{ ...lastTask, agentId: agent.id, name: `Board change ${change}`, updatedAt: change }])
  }

  const redraws = formatTime.mock.calls.filter(([at]) => at >= start && at < start + messages.length).length
  console.info(`Project Chat with ${messages.length} saved messages: ${initialRows} visible rows, ${initialNodes} page elements, ${redraws} settled redraws and ${history.mock.calls.length} history reads across 50 board changes`)
  expect(host.querySelector('.board-columns').textContent).toContain('Board change 50')
  expect(initialRows).toBe(200)
  expect(redraws).toBe(0)
  expect(history).not.toHaveBeenCalled()
  expect(rows()[0].textContent).toContain('Saved message 1801')
  expect(rows().at(-1).textContent).toContain('Saved message 2000')

  await click(button('Show earlier messages'))
  expect(rows()).toHaveLength(400)
  expect(rows()[0].textContent).toContain('Saved message 1601')

  const added = { ...lastTask, id: 'added', code: 'SHOP-8', status: 'Backlog' }
  formatTime.mockClear()
  await updateBoard([lastTask, added])
  expect(history).not.toHaveBeenCalled()
  expect(formatTime).not.toHaveBeenCalled()
  expect(rows()).toHaveLength(400)

  const mergedAt = start + messages.length
  history.mockResolvedValueOnce([...messages, { role: 'assistant', source: 'PerkOS Runtime', content: 'SHOP-8 merged', at: mergedAt }])
  await updateBoard([lastTask, { ...added, status: 'Done', mergeRequest: {
    id: 'merge', pr: 'https://github.com/example/coffee/pull/8', head: 'head', state: 'merged', summary: '', mergedAt, mergedBy: 'PerkOS Runtime',
  } }])
  expect(history).toHaveBeenCalledExactlyOnceWith(shown.id, undefined)
  expect(host.querySelector('.room-activity b')?.textContent).toBe('1')
  expect(rows()).toHaveLength(400)

  await click(button('Show earlier messages'))
  expect(rows()).toHaveLength(600)
  expect(rows()[0].textContent).toContain('Saved message 1401')
})

it('keeps 300 news cards and the done and proposal cards stable across five board changes', async () => {
  vi.stubGlobal('runtimeLifecycle', {})
  const items = [{ what: 'sparky', name: 'Sparky', line: 'Board news' }]
  // NewsCard maps its items whenever it renders.
  const drawNews = vi.spyOn(items, 'map')
  const formatTime = vi.spyOn(timestamps, 'messageTime')
  const formatAge = vi.spyOn(recap, 'agoText')
  const news = Array.from({ length: 300 }, (_, index) => ({ id: `news-${index}`, role: 'assistant', at: index + 1,
    content: 'Board news', card: { kind: 'news', items } }))
  const done = { id: 'done', role: 'assistant', at: 301, content: 'Approved the task',
    card: { kind: 'done', action: 'approve', taskIds: [lastTask.id] } }
  const status = { id: 'status', role: 'assistant', at: 302, content: 'Where it stands', card: { kind: 'status', status: {
    at: 302, merged: [], running: [], groups: [{ decision: 'look', label: 'Look', more: 0,
      items: [{ taskId: lastTask.id, name: lastTask.name, reason: 'Check the result' }] }],
  } } }
  api.projects.sparky.history = vi.fn().mockResolvedValue([...news, done, status, proposal])

  await renderSparky([lastTask])
  await click(button('Show earlier messages'))
  expect(host.querySelectorAll('.sparky-news')).toHaveLength(300)
  expect(drawNews.mock.calls.length).toBeGreaterThanOrEqual(300)
  expect(host.querySelector('.sparky-done').textContent).toBe(done.content)
  expect(host.querySelector('[aria-label="Proposed actions"]')).not.toBeNull()
  expect(pinnedProposal()).not.toBeNull()
  expect(button('Approve')).toBeUndefined()
  drawNews.mockClear()
  formatTime.mockClear()
  formatAge.mockClear()

  for (let change = 1; change <= 5; change++) {
    await renderSparky([{ ...lastTask, updatedAt: change, status: 'Review' }])
    expect(button('Approve').closest('.sparky-status')).not.toBeNull()
  }

  expect(drawNews.mock.calls).toHaveLength(0)
  expect(formatTime).not.toHaveBeenCalled()
  expect(formatAge).not.toHaveBeenCalled()
})

it('reads pinned proposal history once across five quick board changes and coalesces a trailing check', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('runtimeLifecycle', {})
  const history = vi.fn().mockResolvedValue([proposal])
  api.projects.sparky.history = history
  await renderSparky([lastTask])
  expect(pinnedProposal()).not.toBeNull()
  expect(history).toHaveBeenCalledOnce()
  history.mockClear()

  for (let change = 1; change <= 5; change++) await renderSparky([{ ...lastTask, updatedAt: change }])
  expect(history).toHaveBeenCalledExactlyOnceWith(project.id)

  history.mockResolvedValue([{ ...proposal, card: { ...proposal.card, available: false } }])
  await advance(9_999)
  expect(history).toHaveBeenCalledOnce()
  expect(pinnedProposal()).not.toBeNull()
  await advance(1)
  expect(history).toHaveBeenCalledTimes(2)
  expect(pinnedProposal()).toBeNull()
})

it('waits for a pending proposal history read even after ten seconds have passed', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('runtimeLifecycle', {})
  const history = vi.fn().mockResolvedValue([proposal])
  api.projects.sparky.history = history
  await renderSparky([lastTask])
  expect(pinnedProposal()).not.toBeNull()
  history.mockClear()

  let finishRead
  history.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  await renderSparky([{ ...lastTask, updatedAt: 1 }])
  expect(history).toHaveBeenCalledOnce()
  await renderSparky([{ ...lastTask, updatedAt: 2 }])
  await advance(12_000)
  await renderSparky([{ ...lastTask, updatedAt: 3 }])
  expect(history).toHaveBeenCalledOnce()

  // Reopening loads the transcript. Its next board-triggered check still waits for the earlier one.
  await act(async () => root.render(null))
  await renderSparky([{ ...lastTask, updatedAt: 3 }])
  expect(pinnedProposal()).not.toBeNull()
  history.mockClear()
  await renderSparky([{ ...lastTask, updatedAt: 4 }])
  expect(history).not.toHaveBeenCalled()

  await act(async () => finishRead([proposal]))
  expect(history).toHaveBeenCalledExactlyOnceWith(project.id)
})

const routine = { id: 'stock', projectId: 'shop', name: 'Stock check', prompt: 'Count beans', agentId: 'codex',
  ownerNode: 'studio', enabled: true, every: { kind: 'hours', hours: 6 }, createdAt: 0, lastRunAt: 60_000, lastTaskId: lastTask.id }

function mockRoutines(initial = []) {
  let rows = initial
  api.routines = {
    list: vi.fn(async () => rows),
    save: vi.fn(async (projectId, draft) => {
      const saved = { ...rows.find(row => row.id === draft.id), createdAt: 0, ...draft, projectId, id: draft.id ?? 'new' }
      rows = [...rows.filter(row => row.id !== saved.id), saved]
      return saved
    }),
    remove: vi.fn(async (_projectId, id) => { rows = rows.filter(row => row.id !== id) }),
  }
}

it('shows Routines after Knowledge and opens the last run on the board', async () => {
  mockRoutines([routine])
  await render({ tasks: [lastTask] })
  const tabs = host.querySelectorAll('.desk-center-tabs [role="tab"]')
  expect([...tabs].map(node => node.textContent)).toEqual(['Board', 'Editor', 'Knowledge', 'Routines', 'Listeners'])
  await click(tab('Knowledge'))
  await click(tab('Routines'))
  const panel = host.querySelector('[role="tabpanel"][aria-label="Routines"]')
  expect(panel.textContent).toContain('Stock check')
  expect(panel.textContent).toContain('Codex · Studio · Every 6 hours')
  expect(panel.textContent).toContain(`Last run: ${new Date(60_000).toLocaleString()} · Next run: ${new Date(21_660_000).toLocaleString()}`)
  await click(button('SHOP-7'))
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('[role="dialog"]').textContent).toBe('Count beans')
})

it.each([
  { every: { kind: 'hours', hours: 6 }, lastRunAt: new Date(2026, 0, 2, 2).getTime() },
  { every: { kind: 'daily', hour: 8, minute: 0 }, lastRunAt: new Date(2026, 0, 1, 8).getTime() },
])('links a local $every.kind routine wait to its previous delivery until that task is done', async schedule => {
  const dueAt = new Date(2026, 0, 2, 8).getTime()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(dueAt - 1)
  mockRoutines([{ ...routine, ...schedule }])
  const review = { ...lastTask, status: 'Review' }
  await render({ tasks: [review] })
  await click(tab('Routines'))
  const panel = host.querySelector('[role="tabpanel"][aria-label="Routines"]')
  expect(panel.textContent).not.toContain('Waiting for')

  vi.setSystemTime(dueAt)
  await render({ tasks: [review] })
  expect(panel.textContent).toContain('Waiting for SHOP-7')
  await click(button('SHOP-7'))
  expect(host.querySelector('[role="dialog"]').textContent).toBe('Count beans')

  await render({ tasks: [{ ...review, status: 'Done' }] })
  await click(tab('Routines'))
  expect(host.querySelector('[role="tabpanel"][aria-label="Routines"]').textContent).not.toContain('Waiting for')
})

it('keeps the previous task link without guessing when a paired owner’s daily schedule is due', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const lastRunAt = new Date(2026, 0, 1, 8).getTime()
  vi.setSystemTime(new Date(2026, 0, 2, 9))
  mockRoutines([{ ...routine, lastRunAt, every: { kind: 'daily', hour: 8, minute: 0 } }])
  await render({ onDevice: true, tasks: [{ ...lastTask, status: 'Review' }] })
  await click(tab('Routines'))
  const panel = host.querySelector('[role="tabpanel"][aria-label="Routines"]')
  expect(panel.textContent).not.toContain('Waiting for')
  expect(button('SHOP-7')).toBeTruthy()
})

it('saves the switch on a paired device and deletes only after confirmation', async () => {
  mockRoutines([routine])
  await render({ onDevice: true })
  await click(tab('Routines'))
  await click(host.querySelector('[role="switch"]'))
  expect(api.routines.save).toHaveBeenCalledWith('shop', expect.objectContaining({ id: 'stock', enabled: false }))
  expect(host.querySelector('[role="switch"]').getAttribute('aria-checked')).toBe('false')
  await click(button('Delete'))
  expect(host.textContent).toContain('Delete Stock check?')
  expect(api.routines.remove).not.toHaveBeenCalled()
  await click(button('Confirm delete'))
  expect(api.routines.remove).toHaveBeenCalledWith('shop', 'stock')
  expect(host.textContent).toContain('A routine creates a task for an agent on a repeating schedule.')
})

it.each([{ kind: 'hours', hours: 6 }, { kind: 'daily', hour: 8, minute: 0 }])('creates a routine with a $kind schedule', async every => {
  mockRoutines()
  await render()
  await click(tab('Routines'))
  await click(button('New routine'))
  const form = host.querySelector('form[aria-label="New routine"]')
  form.elements.name.value = 'Stock check'
  form.elements.prompt.value = 'Count beans'
  if (every.kind === 'daily') {
    await click(button('How often'))
    await click(button('Every day'))
    api.routines.save.mockRejectedValueOnce(new Error('Agent unavailable'))
    await click(button('Save'))
    expect(form.querySelector('[role="alert"]').textContent).toBe('Agent unavailable')
  }
  await click(button('Save'))
  expect(api.routines.save).toHaveBeenLastCalledWith('shop', { name: 'Stock check', prompt: 'Count beans',
    agentId: 'codex', ownerNode: 'studio', enabled: true, every })
  expect(host.querySelector('[role="tabpanel"]').textContent).toContain(every.kind === 'daily' ? 'Every day at 08:00' : 'Every 6 hours')
})

it('declares and edits routine delivery paths while preserving them when paused', async () => {
  mockRoutines()
  await render()
  await click(tab('Routines'))
  await click(button('New routine'))
  const newRoutine = host.querySelector('form[aria-label="New routine"]')
  newRoutine.elements.name.value = 'Stock check'
  newRoutine.elements.prompt.value = 'Count beans'
  const enterPaths = (form, paths) => act(async () => {
    const input = form.elements.files
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, paths)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await enterPaths(newRoutine, '../private.txt')
  expect(newRoutine.elements.files.getAttribute('aria-invalid')).toBe('true')
  expect(newRoutine.querySelector('[role="alert"]').textContent).toBe('Enter paths relative to the project folder.')
  expect(button('Save').disabled).toBe(true)
  await enterPaths(newRoutine, Array.from({ length: 11 }, (_, index) => `output-${index}.md`).join('\n'))
  expect(newRoutine.querySelector('[role="alert"]').textContent).toBe('Enter up to 10 files.')
  expect(button('Save').disabled).toBe(true)
  expect(api.routines.save).not.toHaveBeenCalled()

  await enterPaths(newRoutine, 'reports/memo.md\nmanifest.txt')
  await click(button('Save'))
  expect(api.routines.save).toHaveBeenLastCalledWith('shop', expect.objectContaining({ files: ['reports/memo.md', 'manifest.txt'] }))
  expect(host.textContent).toContain('Delivery files · reports/memo.md, manifest.txt')

  await click(host.querySelector('[role="switch"]'))
  const pauseDraft = api.routines.save.mock.lastCall[1]
  expect(pauseDraft.enabled).toBe(false)
  expect(pauseDraft).not.toHaveProperty('files')
  expect(host.textContent).toContain('Delivery files · reports/memo.md, manifest.txt')

  await click(button('Edit Stock check'))
  const editRoutine = host.querySelector('form[aria-label="Edit Stock check"]')
  expect(editRoutine.elements.name.value).toBe('Stock check')
  expect(editRoutine.elements.files.value).toBe('reports/memo.md\nmanifest.txt')
  await enterPaths(editRoutine, '')
  await click(button('Save'))
  expect(api.routines.save).toHaveBeenLastCalledWith('shop', expect.objectContaining({ id: 'new', enabled: false, files: [] }))
  expect(host.textContent).not.toContain('reports/memo.md')
})

it('folds each side away and remembers it per project; Sparky folded shows what is new', async () => {
  await render({ unread: 3 })
  await click(button('Hide the chat panel'))
  expect(host.querySelector('.sparky-panel')).toBeNull()
  expect(button('Show chat, 3 new').textContent).toBe('3')
  await click(tab('Editor'))
  await click(button('Hide the left panel'))
  expect(button("Show the project's files")).toBeTruthy()
  for (const label of ['Board', 'Knowledge']) {
    await click(tab(label))
    expect(left()).toBeNull()
    await click(tab('Editor'))
    expect(button("Show the project's files")).toBeTruthy()
  }

  await act(async () => root.unmount())
  root = createRoot(host)
  await render({ unread: 3 })
  expect(host.querySelector('.sparky-panel')).toBeNull()
  expect(button("Show the project's files")).toBeTruthy()
  // Another project opens as it was left there: with everything shown.
  await render({ shown: { ...project, id: 'bakery', name: 'Bakery' } })
  expect(host.querySelector('.sparky-panel')).not.toBeNull()
  await click(tab('Editor'))
  expect(host.querySelector('.desk-files')).not.toBeNull()
  await render({ unread: 3 })
  expect(button("Show the project's files")).toBeTruthy()
  await click(button("Show the project's files"))
  expect(host.querySelector('.desk-files')).not.toBeNull()
  await click(button('Show chat, 3 new'))
  expect(host.querySelector('.sparky-panel')).not.toBeNull()
})

it("opens the team's chat, or Sparky, when something asks for it, once per ask", async () => {
  const ask = { projectId: 'shop', open: 'chat' }
  // The ask that opened the project is answered as the board shows.
  await render({ ask })
  expect(switchTo('Project chat').getAttribute('aria-pressed')).toBe('true')
  expect(right().textContent).toContain('Team chat here')
  expect(right().querySelector('.sparky-panel')).toBeNull()
  await click(switchTo('Sparky PM'))
  expect(right().querySelector('.room')).toBeNull()
  // A consumed ask cannot override a later choice.
  await act(async () => root.unmount())
  root = createRoot(host)
  await render({ ask })
  expect(switchTo('Sparky PM').getAttribute('aria-pressed')).toBe('true')
  await render({ ask: { projectId: 'bakery', open: 'chat' } })
  expect(right().querySelector('.room')).toBeNull()
  await click(button('Hide the chat panel'))
  await click(button('Chat'))
  expect(right().querySelector('.room')).not.toBeNull()
  await render({ ask: { projectId: 'shop', open: 'sparky' } })
  expect(right().querySelector('.sparky-panel')).not.toBeNull()
})

it('remembers the last chat per project and shows unread counts on the inactive choice', async () => {
  await render({ unread: 3, chatUnread: 2 })
  expect(switchTo('Sparky PM').getAttribute('aria-pressed')).toBe('true')
  expect(switchTo('Project chat').querySelector('[aria-label="2 unread"]')).not.toBeNull()
  await click(switchTo('Project chat'))
  expect(switchTo('Sparky PM').querySelector('[aria-label="3 unread"]')).not.toBeNull()
  expect(switchTo('Project chat').querySelector('.rail-count')).toBeNull()
  await act(async () => root.unmount())
  root = createRoot(host)
  await render()
  expect(switchTo('Project chat').getAttribute('aria-pressed')).toBe('true')
  await render({ shown: { ...project, id: 'bakery' } })
  expect(switchTo('Sparky PM').getAttribute('aria-pressed')).toBe('true')
  await render()
  expect(switchTo('Project chat').getAttribute('aria-pressed')).toBe('true')
})

it('restores separate drafts for Sparky, the team, and an agent when switching chats', async () => {
  await render({ realChats: true })
  const composer = () => right().querySelector('textarea')
  const type = value => act(async () => {
    const input = composer()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await type('Ask Sparky about status')
  await click(switchTo('Project chat'))
  expect(composer().value).toBe('')
  await type('Ask the team about reviews')
  await click(right().querySelector('.room-pick:nth-child(2)'))
  expect(composer().value).toBe('')
  await type('Ask Codex about the build')
  await click(switchTo('Sparky PM'))
  expect(composer().value).toBe('Ask Sparky about status')
  await click(switchTo('Project chat'))
  expect(composer().value).toBe('Ask Codex about the build')
  await click(right().querySelector('.room-pick:first-child'))
  expect(composer().value).toBe('Ask the team about reviews')
})

it('shows the board, not the editor kept for the project, when a clicked notice marks several tasks', async () => {
  localStorage.setItem('perkos.desk.shop', JSON.stringify({ center: 'editor', picked: 'README.md' }))
  const tasks = ['t1', 't2'].map(id => ({ id, projectId: 'shop', name: id, prompt: '', status: 'Review', priority: 'Medium', createdAt: 0, updatedAt: 0 }))
  const used = []
  await render({ tasks, open: { taskIds: ['t1', 't2'], version: 1 }, onOpened: version => used.push(version) })
  expect(used).toEqual([1])
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelectorAll('.board-card[data-needs-you="true"]')).toHaveLength(2)
})

it('opens with both side panels folded on a narrow window, where they would cover the board', async () => {
  vi.stubGlobal('matchMedia', vi.fn(query => ({ matches: query === '(max-width: 1279px)', addEventListener: noop, removeEventListener: noop })))
  await render()
  expect(host.querySelector('.desk-files')).toBeNull()
  expect(host.querySelector('.sparky-panel')).toBeNull()
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(left()).toBeNull()
  await click(tab('Editor'))
  expect(button("Show the project's files")).toBeTruthy()
  await click(button("Show the project's files"))
  expect(host.querySelector('.desk-files')).not.toBeNull()
  // On a phone the desk's board swipes one column at a time, as every board does there.
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const swipe = css.indexOf('.desk-workspace .board-columns { grid-template-columns: none; grid-auto-columns: 84%;')
  expect(swipe).toBeGreaterThan(css.indexOf('.desk-workspace .board-columns { grid-template-columns: repeat(4'))
  expect(css.slice(css.lastIndexOf('@media', swipe)).startsWith('@media (max-width: 720px) {')).toBe(true)
})

it('shows the board, not the editor kept for the project, while the board is maximized', async () => {
  localStorage.setItem('perkos.desk.shop', JSON.stringify({ center: 'editor', picked: 'README.md' }))
  await render({ maximized: true })
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(tab('Editor')).toBeUndefined()
  // Restored, the editor is where it was.
  await render({ maximized: false })
  expect(tab('Editor').getAttribute('aria-selected')).toBe('true')
})

it('says so when the project has no folder on this computer', async () => {
  await render({ shown: { ...project, folder: undefined } })
  await click(tab('Editor'))
  expect(left().textContent).toContain('This project has no folder on this computer yet.')
  expect(api.projects.folder).not.toHaveBeenCalled()
  expect(host.textContent).toContain('Pick a file on the left to read it here.')
})

it('renders neither Files nor Editor on a paired phone or browser', async () => {
  // Even when the desk was left on the editor with a file picked.
  localStorage.setItem('perkos.desk.shop', JSON.stringify({ center: 'editor', picked: 'README.md' }))
  await render({ onDevice: true })
  expect(left()).toBeNull()
  expect(tab('Editor')).toBeUndefined()
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(host.querySelector('.desk-editor')).toBeNull()
  expect(api.projects.folder).not.toHaveBeenCalled()
  expect(api.projects.file).not.toHaveBeenCalled()
  // The team's chat and Sparky are there as on the computer.
  await click(switchTo('Project chat'))
  expect(right().textContent).toContain('Team chat here')
  expect(right().querySelector('.sparky-panel')).toBeNull()
})

it('opens one exact plugin review and rechecks on the computer running the seat', async () => {
  const original = HTMLDialogElement.prototype.showModal
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  const lock = JSON.stringify({ source: 'https://github.com/PerkOS-xyz/PerkOS-Runtime-Plugins',
    plugins: { ffmpeg: { version: '0.2.0', sha256: 'a'.repeat(64) } } })
  const shown = { ...project, desk: { descriptor: { pluginsLock: lock } },
    team: [{ seat: 'editor', agentId: 'codex', agentName: 'Codex', nodeId: 'mini' }] }
  const requirement = { id: 'ffmpeg', label: 'FFmpeg', expected: '>=7.1.0 <9.0.0',
    probe: { executable: 'ffmpeg', args: ['-version'] }, guidance: 'Install FFmpeg using Homebrew.' }
  const pending = { id: 'ffmpeg', version: '0.2.0', sha256: 'a'.repeat(64), status: 'review', token: 'review-mini',
    license: { name: 'LGPL', policy: 'installed-by-person' }, settings: { env: { EXAMPLE_TELEMETRY: 'off' } },
    capabilities: ['video.trim'], grants: [{ seat: 'editor', agentName: 'Codex', runtime: 'codex', capabilities: ['video.trim'] }],
    requirements: [requirement] }
  api.nodes = { call: vi.fn(async (node, _method, [, , action]) => ({
    node: { id: node, name: node === 'mini' ? 'Mac mini' : 'Other Mac' },
    seats: [{ seat: 'editor', agentName: 'Codex', capability: 'video.record-window', reason: 'No verified release in the desk lock provides this capability.' }], plugins: [
      action?.kind === 'decline' ? { ...pending, status: 'declined' } :
        action ? { ...pending, status: 'approved', requirements: [{ ...requirement,
        readiness: { status: 'missing', executionNodeId: node } }] } : pending,
    ],
  })) }
  try {
    await render({ shown })
    expect(host.textContent).toContain('Codex (editor) · video.record-window · No verified release')
    await click(button('Review plugin'))
    const dialog = host.querySelector('dialog[open]')
    expect(dialog.textContent).toContain('ffmpeg@0.2.0')
    expect(dialog.textContent).toContain('Mac mini (mini)')
    expect(dialog.textContent).toContain('LGPL')
    expect(dialog.textContent).toContain('video.trim')
    expect(dialog.textContent).toContain('editor (Codex, codex)')
    expect(dialog.textContent).toContain('["ffmpeg","-version"]')
    expect(dialog.textContent).toContain('EXAMPLE_TELEMETRY')
    await click(button('Approve and check'))
    expect(api.nodes.call).toHaveBeenLastCalledWith('mini', 'desks.pluginReviews',
      ['shop', lock, { kind: 'approve', id: 'ffmpeg', token: pending.token }])
    expect(host.textContent).toContain('FFmpeg · missing · Expected >=7.1.0 <9.0.0 · Detected none.')
    expect(host.textContent).toContain(requirement.guidance)
    await click(button('Recheck'))
    expect(api.nodes.call).toHaveBeenLastCalledWith('mini', 'desks.pluginReviews',
      ['shop', lock, { kind: 'recheck', id: 'ffmpeg', token: pending.token }])

    await click(button('View plugin review'))
    await click(button('Revoke approval'))
    expect(api.nodes.call).toHaveBeenLastCalledWith('mini', 'desks.pluginReviews',
      ['shop', lock, { kind: 'decline', id: 'ffmpeg', token: pending.token }])
    expect(host.textContent).toContain('Declined for these seats.')
    await click(button('View plugin review'))
    await click(button('Approve and check'))
    expect(api.nodes.call).toHaveBeenLastCalledWith('mini', 'desks.pluginReviews',
      ['shop', lock, { kind: 'approve', id: 'ffmpeg', token: pending.token }])

    await render({ shown: { ...shown, team: [{ ...shown.team[0], nodeId: 'other' }] } })
    expect(host.textContent).not.toContain('Mac mini')
    expect(host.textContent).toContain('Other Mac · Review required')
    expect(api.nodes.call).toHaveBeenLastCalledWith('other', 'desks.pluginReviews', ['shop', lock])
  } finally {
    if (original) HTMLDialogElement.prototype.showModal = original
    else delete HTMLDialogElement.prototype.showModal
  }
})
