// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { SparkyPanel } from '../src/renderer/src/work/SparkyPanel'
import { ProjectChat } from '../src/renderer/src/work/ProjectChat'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => <div>Knowledge content</div> }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/work/CodeView', () => ({ CodeView: ({ text, path }) => <pre aria-label={`Contents of ${path}`}>{text}</pre> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ STATUSES: ['Backlog', 'In progress', 'Review', 'Done'], TaskDialog: () => null }))

const noop = () => {}
const project = { id: 'shop', name: 'Coffee shop', goal: 'Sell beans', folder: '/work/shop' }
const sparky = { id: 'sparky', name: 'Sparky', role: 'assistant', avatar: 'sparky' }
const agent = { id: 'codex', name: 'Codex', role: 'builder' }
let host, root, api

function Desk({ shown = project, ask, unread = 0, chatUnread = 0, realChats = false, tasks = [], open, onOpened, maximized = false, onDevice = false }) {
  const [knowledge, setKnowledge] = useState(false)
  const [speaker, setSpeaker] = useState()
  return <OnDevice.Provider value={onDevice}><ProjectBoard project={shown} tasks={tasks} open={open} onOpened={onOpened} agents={[]} crews={[]} work={[]} onEdit={noop} maximized={maximized} onMaximized={noop}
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
  vi.unstubAllGlobals()
})

it('renders Files only on Editor and keeps chat open across all three tabs', async () => {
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
  await click(switchTo('Sparky'))
  expect(right().querySelector('.room')).toBeNull()
  // A consumed ask cannot override a later choice.
  await act(async () => root.unmount())
  root = createRoot(host)
  await render({ ask })
  expect(switchTo('Sparky').getAttribute('aria-pressed')).toBe('true')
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
  expect(switchTo('Sparky').getAttribute('aria-pressed')).toBe('true')
  expect(switchTo('Project chat').querySelector('[aria-label="2 unread"]')).not.toBeNull()
  await click(switchTo('Project chat'))
  expect(switchTo('Sparky').querySelector('[aria-label="3 unread"]')).not.toBeNull()
  expect(switchTo('Project chat').querySelector('.rail-count')).toBeNull()
  await act(async () => root.unmount())
  root = createRoot(host)
  await render()
  expect(switchTo('Project chat').getAttribute('aria-pressed')).toBe('true')
  await render({ shown: { ...project, id: 'bakery' } })
  expect(switchTo('Sparky').getAttribute('aria-pressed')).toBe('true')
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
  await click(switchTo('Sparky'))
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
