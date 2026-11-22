// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TopBar } from '../src/renderer/src/nav/TopBar'
import { OnDevice } from '../src/renderer/src/remote/device'
import { AppShell } from '../src/renderer/src/AppShell'
import { ProjectBoard, readChatHidden } from '../src/renderer/src/work/ProjectBoard'
import { useBoardMaximized } from '../src/renderer/src/work/useBoardMaximized'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => <div>Knowledge content</div> }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({
  TerminalPanel: ({ onClose }) => <div className="terminal-panel"><button onClick={onClose}>Close terminal</button></div>,
}))
vi.mock('../src/renderer/src/work/Dialogs', () => ({
  STATUSES: ['Backlog', 'In progress', 'Review', 'Done'],
  TaskDialog: ({ onClose }) => <div role="dialog" onKeyDown={event => { if (event.key === 'Escape') onClose() }}><button autoFocus>Task form</button></div>,
}))

const noop = () => {}
const railKey = 'perkos.rail.minimized'
const chatKey = 'perkos.projectChat.hidden'
const project = { id: 'project', name: 'Project', goal: 'The full project description' }
let host, root

function Workspace({ focusSetting, onFocused, paired = false, project: shown = project, tasks = [], showMenu = false, onNavigate = noop }) {
  const [menuRequest, setMenuRequest] = useState()
  const leaveSettings = useRef()
  const [maximized, setMaximized] = useBoardMaximized()
  const [knowledge, setKnowledge] = useState(false)
  const [chatHidden] = useState(readChatHidden)
  const [railMinimized] = useState(() => localStorage.getItem(railKey) === '1')
  return <OnDevice.Provider value={paired}><AppShell boardMaximized={maximized} railExpanded={!railMinimized} railMinimized={railMinimized} onRailExpanded={noop} onRailMinimized={noop} tab="projects" onNavigate={to => leaveSettings.current ? leaveSettings.current(() => onNavigate(to)) : onNavigate(to)} agentCount={0} projectCount={1} nodeCount={0} onlineNodeCount={0}>
    {showMenu && <TopBar place="project" orgs={[]} projects={[shown]} project={shown} agents={[]}
      onProjectSettings={() => setMenuRequest('workspace')} />}
    <ProjectBoard project={shown} tasks={tasks} agents={[]} crews={[]} work={[]} onEdit={noop}
      focusSetting={focusSetting ?? menuRequest} onFocused={() => { setMenuRequest(undefined); onFocused?.() }} leaveSettings={leaveSettings}
      maximized={maximized} onMaximized={setMaximized} knowledge={knowledge} onToggleKnowledge={() => setKnowledge(open => !open)}
      chatHidden={chatHidden} chat={<div>Project chat</div>} />
  </AppShell></OnDevice.Provider>
}

const render = () => act(async () => root.render(<Workspace />))
const click = button => act(async () => button.click())
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent === label)
const sidebar = () => host.querySelector('#app-sidebar')
const chat = () => host.querySelector('.project-chat-panel')
const goal = () => host.querySelector('.board-goal')
const press = (key, init = {}, target = window) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})
const shortcut = () => press('M', { shiftKey: true, ...(navigator.userAgent.includes('Mac') ? { metaKey: true } : { ctrlKey: true }) })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: noop, removeEventListener: noop })))
  vi.stubGlobal('perkos', { brakes: { get: async () => ({ stopped: false }) }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => noop })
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

it.each([false, true])('preserves the sidebar and chat preferences (minimized and hidden: %s)', async hidden => {
  localStorage.setItem(railKey, hidden ? '1' : '0')
  localStorage.setItem(chatKey, String(hidden))
  await render()
  expect(sidebar().hidden).toBe(false)
  expect(Boolean(chat())).toBe(!hidden)
  expect(goal().textContent).toBe(project.goal)

  const toggle = button('Maximize')
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  await click(toggle)
  expect(button('Restore')).toBe(toggle)
  expect(document.activeElement).toBe(toggle)
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  expect(sidebar().hidden).toBe(true)
  expect(chat()).toBeNull()
  expect(goal()).toBeNull()
  expect(localStorage.getItem(railKey)).toBe(hidden ? '1' : '0')
  expect(localStorage.getItem(chatKey)).toBe(String(hidden))

  await click(toggle)
  expect(button('Maximize')).toBe(toggle)
  expect(document.activeElement).toBe(toggle)
  expect(sidebar().hidden).toBe(false)
  expect(host.querySelector('.app').dataset.railMinimized).toBe(hidden ? 'true' : undefined)
  expect(Boolean(chat())).toBe(!hidden)
  expect(goal().textContent).toBe(project.goal)
  expect(localStorage.getItem(railKey)).toBe(hidden ? '1' : '0')
  expect(localStorage.getItem(chatKey)).toBe(String(hidden))
})

it('toggles by shortcut and only restores on Escape once the dialog or menu is closed', async () => {
  await render()
  await shortcut()
  const toggle = button('Restore')
  expect(document.activeElement).toBe(toggle)
  await click(button('+ Task'))
  const dialog = host.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  await press('Escape', {}, dialog.querySelector('button'))
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(button('Restore')).toBe(toggle)

  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  host.append(menu)
  await press('Escape')
  expect(button('Restore')).toBe(toggle)
  menu.remove()

  await press('Escape')
  expect(button('Maximize')).toBe(toggle)
  expect(document.activeElement).toBe(toggle)
  await shortcut()
  expect(button('Restore')).toBe(toggle)
  await shortcut()
  expect(button('Maximize')).toBe(toggle)
})

it('opens another window on the displayed project from the desktop header', async () => {
  const open = vi.fn().mockResolvedValue(undefined)
  window.perkos.windows = { open }
  const shown = { ...project, id: 'another-project' }
  await act(async () => root.render(<Workspace project={shown} />))

  const newWindow = button('New window')
  expect(button('Maximize').parentElement.nextElementSibling).toBe(newWindow.parentElement)
  await click(newWindow)
  expect(open).toHaveBeenCalledExactlyOnceWith(shown.id)
  await click(button('Maximize'))
  expect(button('New window')).toBe(newWindow)
})

it('shows the window-opening error in the board', async () => {
  window.perkos.windows = { open: vi.fn().mockRejectedValue(new Error('Could not open the project window.')) }
  await render()
  await click(button('New window'))
  expect(host.querySelector('.board-error[role="alert"]').textContent).toBe('Could not open the project window.')
})

it('hides New window from paired devices', async () => {
  await act(async () => root.render(<Workspace paired />))
  expect(button('New window')).toBeUndefined()
  await click(button('Maximize'))
  expect(button('New window')).toBeUndefined()
})

it('remembers maximize on reload in Compact view', async () => {
  await render()
  await click(button('Compact'))
  await click(button('Maximize'))
  await act(async () => root.unmount())
  root = createRoot(host)
  await render()
  expect(button('Restore').getAttribute('aria-pressed')).toBe('true')
  expect(sidebar().hidden).toBe(true)
  expect(chat()).toBeNull()
  expect(host.querySelector('.board-columns').dataset.compact).toBe('true')
})

it('opens Knowledge and Terminal from the maximized header with the columns still mounted', async () => {
  await render()
  await click(button('Maximize'))
  const columns = host.querySelector('.board-columns')
  const menu = document.getElementById(button('More').getAttribute('popovertarget'))
  const action = label => [...menu.querySelectorAll('button')].find(node => node.textContent === label)

  await click(action('Knowledge'))
  expect(host.querySelector('.project-knowledge').textContent).toContain('Knowledge content')
  expect(host.querySelector('.board-columns')).toBe(columns)
  await click(host.querySelector('[aria-label="Close project knowledge"]'))
  expect(host.querySelector('.project-knowledge')).toBeNull()
  await click(action('Terminal'))
  expect(host.querySelector('.board-area > .terminal-panel')).not.toBeNull()
  expect(host.querySelector('.board-columns')).toBe(columns)
  await click(button('Close terminal'))
  expect(host.querySelector('.terminal-panel')).toBeNull()
  expect(button('Restore')).toBeDefined()
})

const settings = () => host.querySelector('main[aria-label="Project settings"]:not([hidden])')
const settingButton = label => [...settings().querySelectorAll('button')].find(node => node.textContent === label)
const reviewLimit = () => settings().querySelector('[data-review-limit]')
const changeLimit = value => act(async () => {
  const input = reviewLimit()
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

it.each(['Back to board', 'Escape', 'navigation'])('confirms discarding project settings via %s', async method => {
  const { showModal } = HTMLDialogElement.prototype
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  try {
    const navigate = vi.fn()
    await act(async () => root.render(<Workspace onNavigate={navigate} />))
    const toggle = button('Project settings')
    await click(toggle)
    await click(settingButton('Board'))
    await changeLimit('3')
    const attemptClose = () => method === 'Escape' ? press('Escape', {}, reviewLimit())
      : method === 'navigation' ? click(sidebar().querySelector('button[title="Back to Home"]'))
      : click(settingButton('Back to board'))
    await attemptClose()
    expect(host.querySelector('dialog[open] h2').textContent).toBe('Discard your changes?')
    expect(navigate).not.toHaveBeenCalled()
    await click(settingButton('Keep editing'))
    expect(reviewLimit().value).toBe('3')
    await attemptClose()
    await click(settingButton('Discard'))
    expect(settings()).toBeNull()
    expect(navigate.mock.calls).toEqual(method === 'navigation' ? [['home']] : [])
    await click(toggle)
    expect(reviewLimit().value).toBe('5')
  } finally {
    HTMLDialogElement.prototype.showModal = showModal
  }
})

it('opens Project settings from the project menu and keeps the draft across sections', async () => {
  const setReviewLimit = vi.fn().mockResolvedValue(undefined)
  window.perkos.projects = { setReviewLimit }
  await act(async () => root.render(<Workspace showMenu />))
  await click(host.querySelector('.crumb-button[data-current="true"]'))
  const action = [...host.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === 'Project settings')
  await click(action)
  expect(settings().hasAttribute('popover')).toBe(false)
  expect([...settings().querySelectorAll('nav button')].map(item => item.textContent)).toEqual([
    'Appearance', 'Workspace', 'Review and merge', 'Routing', 'Board', 'Audit', 'Name and goal',
  ])
  expect(settingButton('Workspace').getAttribute('aria-current')).toBe('true')
  await click(settingButton('Board'))
  await changeLimit('0.5')
  await click(settingButton('Routing'))
  expect(reviewLimit().closest('section').hidden).toBe(true)
  await click(settingButton('Save'))
  expect(setReviewLimit).not.toHaveBeenCalled()
  expect(reviewLimit().closest('section').hidden).toBe(false)
  expect(settings().querySelector('[role="alert"]').textContent).toContain('whole number')
  expect(reviewLimit().closest('.project-setting').textContent).toContain('Changed')
  const actions = settings().querySelectorAll('.project-settings-actions')
  expect([...actions].map(row => [...row.querySelectorAll('button')].map(item => item.textContent))).toEqual([
    ['Save', 'Cancel'], ['Save', 'Cancel'],
  ])
  await click(actions[1].querySelector('button:last-of-type'))
  expect(reviewLimit().value).toBe('5')
  await changeLimit('3')
  await click(settingButton('Review and merge'))
  await click(actions[1].querySelector('button'))
  expect(setReviewLimit).toHaveBeenCalledWith(project.id, 3)
  await click(settingButton('Back to board'))
  expect(settings()).toBeNull()
  await click(button('Project settings'))
  await click(settingButton('Board'))
  expect(reviewLimit().value).toBe('3')
})

it('returns to the same scroll position, card and cycle filter', async () => {
  const shown = { ...project, currentCycleId: 'current', cycles: [
    { id: 'old', number: 1, closedAt: 100 }, { id: 'current', number: 2 },
  ] }
  const tasks = [{ id: 'card', projectId: project.id, cycleId: 'old', code: 'TASK-1', name: 'Past task', status: 'Done', updatedAt: 0, createdAt: 0 }]
  await act(async () => root.render(<Workspace project={shown} tasks={tasks} />))
  const cycle = host.querySelector('button[aria-label="Cycle"]')
  await act(async () => cycle.click())
  await act(async () => host.querySelector('[role="listbox"][aria-label="Cycle"] [role="option"]').click())
  await click(host.querySelector('.board-card'))
  const card = host.querySelector('[aria-label="Past cycle task"]')
  expect(card.textContent).toContain('Past task')
  const columns = host.querySelector('.board-columns')
  const list = host.querySelector('[data-status="Done"] .board-cards')
  columns.scrollLeft = 150
  list.scrollTop = 240
  await click(button('Project settings'))
  expect(host.querySelector('.board').hasAttribute('inert')).toBe(true)
  await click(settingButton('Back to board'))
  expect(host.querySelector('.board').hasAttribute('inert')).toBe(false)
  expect(host.querySelector('[aria-label="Past cycle task"]')).toBe(card)
  expect(host.querySelector('.board-columns')).toBe(columns)
  expect(columns.scrollLeft).toBe(150)
  expect(list.scrollTop).toBe(240)
  expect(cycle.textContent).toContain('Cycle 1 · closed')
})

it('shows read-only Project settings on a paired device', async () => {
  await act(async () => root.render(<Workspace paired />))
  await click(button('Project settings'))
  await click(settingButton('Board'))
  expect(reviewLimit().disabled).toBe(true)
  expect(settingButton('Save')).toBeUndefined()
  expect(settingButton('Cancel')).toBeUndefined()
  expect(settingButton('Audit')).toBeUndefined()
  await click(settingButton('Name and goal'))
  expect(settings().textContent).toContain(project.goal)
  expect(settingButton('Edit name and goal')).toBeUndefined()
  await click(settingButton('Back to board'))
  expect(settings()).toBeNull()
})

it('opens Project settings and focuses Review limit when requested by Home', async () => {
  const onFocused = vi.fn()
  await act(async () => root.render(<Workspace focusSetting="reviewLimit" onFocused={onFocused} />))
  expect(document.activeElement).toBe(reviewLimit())
  expect(onFocused).toHaveBeenCalledOnce()
  await press('Escape', {}, document.activeElement)
  expect(settings()).toBeNull()
})
