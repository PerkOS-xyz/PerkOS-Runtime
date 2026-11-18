// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => <div>Knowledge content</div> }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({ TerminalPanel: () => null }))
vi.mock('../src/renderer/src/work/CodeView', () => ({ CodeView: ({ text, path }) => <pre aria-label={`Contents of ${path}`}>{text}</pre> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ STATUSES: ['Backlog', 'In progress', 'Review', 'Done'], TaskDialog: () => null }))

const noop = () => {}
const project = { id: 'shop', name: 'Coffee shop', goal: 'Sell beans', folder: '/work/shop' }
let host, root, api

function Desk({ shown = project, ask, unread = 0, tasks = [], open, onOpened, maximized = false, onDevice = false }) {
  const [knowledge, setKnowledge] = useState(false)
  return <OnDevice.Provider value={onDevice}><ProjectBoard project={shown} tasks={tasks} open={open} onOpened={onOpened} agents={[]} crews={[]} work={[]} onEdit={noop} maximized={maximized} onMaximized={noop}
    knowledge={knowledge} onToggleKnowledge={() => setKnowledge(open => !open)}
    chat={<div className="room">Team chat here</div>}
    desk={{ ask, unread, sparky: collapse => <section className="sparky-panel"><button type="button" onClick={collapse}>Hide Sparky</button>Sparky here</section> }} /></OnDevice.Provider>
}

const render = props => act(async () => root.render(<Desk {...props} />))
const click = element => act(async () => element.click())
const tab = (label, within = host) => [...within.querySelectorAll('[role="tab"]')].find(node => node.textContent === label)
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent === label || node.getAttribute('aria-label') === label)
const left = () => host.querySelector('.desk-left')
const right = () => host.querySelector('.desk-right')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: noop, removeEventListener: noop })))
  api = {
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => noop,
    projects: {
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

it('lays the project out as a desk: its files, the board in the middle, Sparky on the right', async () => {
  await render()
  expect(tab('Files', left()).getAttribute('aria-selected')).toBe('true')
  expect([...left().querySelectorAll('.desk-file')].map(node => node.textContent)).toEqual(['src', 'README.md'])
  expect(api.projects.folder).toHaveBeenCalledWith('shop', '')
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(right().textContent).toContain('Sparky here')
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
  expect(host.textContent).toContain('Knowledge content')
  await click(tab('Board'))
  expect(host.querySelector('.board-columns')).not.toBeNull()
})

it('folds each side away and remembers it per project; Sparky folded shows what is new', async () => {
  await render({ unread: 3 })
  await click(button('Hide Sparky'))
  expect(host.querySelector('.sparky-panel')).toBeNull()
  expect(button('Show Sparky, 3 new').textContent).toBe('3')
  await click(button('Hide the left panel'))
  expect(host.querySelector('.desk-files')).toBeNull()

  await act(async () => root.unmount())
  root = createRoot(host)
  await render({ unread: 3 })
  expect(host.querySelector('.sparky-panel')).toBeNull()
  expect(host.querySelector('.desk-files')).toBeNull()
  // Another project opens as it was left there: with everything shown.
  await render({ shown: { ...project, id: 'bakery', name: 'Bakery' } })
  expect(host.querySelector('.sparky-panel')).not.toBeNull()
  expect(host.querySelector('.desk-files')).not.toBeNull()
  await render({ unread: 3 })
  await click(button('Show Sparky, 3 new'))
  expect(host.querySelector('.sparky-panel')).not.toBeNull()
})

it("opens the team's chat, or Sparky, when something asks for it, once per ask", async () => {
  const ask = { projectId: 'shop', open: 'chat' }
  // The ask that opened the project is answered as the board shows.
  await render({ ask })
  expect(tab('Team chat', left()).getAttribute('aria-selected')).toBe('true')
  expect(left().textContent).toContain('Team chat here')
  await click(tab('Files', left()))
  expect(left().textContent).not.toContain('Team chat here')
  // The same ask, when the board shows again, is not answered twice; an ask for another project is not this one's.
  await act(async () => root.unmount())
  root = createRoot(host)
  await render({ ask })
  expect(left().textContent).not.toContain('Team chat here')
  await render({ ask: { projectId: 'bakery', open: 'chat' } })
  expect(left().textContent).not.toContain('Team chat here')
  await click(button('Hide Sparky'))
  await render({ ask: { projectId: 'shop', open: 'sparky' } })
  expect(host.querySelector('.sparky-panel')).not.toBeNull()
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
  expect(left().textContent).toContain('This project has no folder on this computer yet.')
  expect(api.projects.folder).not.toHaveBeenCalled()
  await click(tab('Editor'))
  expect(host.textContent).toContain('Pick a file on the left to read it here.')
})

it('shows no files on a paired phone or browser: one line says where they show, and nothing is asked', async () => {
  // Even when the desk was left on the editor with a file picked.
  localStorage.setItem('perkos.desk.shop', JSON.stringify({ center: 'editor', picked: 'README.md' }))
  await render({ onDevice: true })
  expect(tab('Files', left()).getAttribute('aria-selected')).toBe('true')
  expect(left().querySelector('.desk-side-body').textContent).toBe('Files show only on the computer itself.')
  expect(left().querySelector('.desk-file')).toBeNull()
  expect(tab('Editor')).toBeUndefined()
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('.board-columns')).not.toBeNull()
  expect(host.querySelector('.desk-editor')).toBeNull()
  expect(api.projects.folder).not.toHaveBeenCalled()
  expect(api.projects.file).not.toHaveBeenCalled()
  // The team's chat and Sparky are there as on the computer.
  await click(tab('Team chat', left()))
  expect(left().textContent).toContain('Team chat here')
  expect(right().textContent).toContain('Sparky here')
})
