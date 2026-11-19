// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

function Workspace({ focusSetting, onFocused }) {
  const [maximized, setMaximized] = useBoardMaximized()
  const [knowledge, setKnowledge] = useState(false)
  const [chatHidden] = useState(readChatHidden)
  const [railMinimized] = useState(() => localStorage.getItem(railKey) === '1')
  return <AppShell boardMaximized={maximized} railExpanded={!railMinimized} railMinimized={railMinimized} onRailExpanded={noop} onRailMinimized={noop} tab="projects" onNavigate={noop} agentCount={0} projectCount={1} nodeCount={0} onlineNodeCount={0}>
    <ProjectBoard project={project} tasks={[]} agents={[]} crews={[]} work={[]} onEdit={noop}
      focusSetting={focusSetting} onFocused={onFocused}
      maximized={maximized} onMaximized={setMaximized} knowledge={knowledge} onToggleKnowledge={() => setKnowledge(open => !open)}
      chatHidden={chatHidden} chat={<div>Project chat</div>} />
  </AppShell>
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
  vi.stubGlobal('perkos', { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => noop })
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

it.each(['close button', 'Escape', 'outside click'])('confirms discarding project settings via %s', async method => {
  const { showModal } = HTMLDialogElement.prototype
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  try {
    await render()
    const toggle = button('Project settings')
    const panel = document.getElementById(toggle.getAttribute('popovertarget'))
    await click(toggle)
    const limit = panel.querySelector('[data-review-limit]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(limit, '3')
      limit.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const attemptClose = () => method === 'Escape' ? press('Escape', {}, limit)
      : click(method === 'close button' ? panel.querySelector('[aria-label="Close project settings"]') : goal())
    await attemptClose()
    expect(host.querySelectorAll('dialog[open]')).toHaveLength(1)
    expect(host.querySelector('dialog h2').textContent).toBe('Discard your changes?')
    await click(button('Keep editing'))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(limit.value).toBe('3')
    await attemptClose()
    await click(button('Discard'))
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('dialog')).toBeNull()
    await click(toggle)
    expect(limit.value).toBe('5')
  } finally {
    HTMLDialogElement.prototype.showModal = showModal
  }
})

it('opens Project settings and focuses Review limit when requested by Home', async () => {
  const onFocused = vi.fn()
  // jsdom applies the closed popover style without implementing showPopover.
  const style = document.createElement('style')
  style.textContent = '[aria-label="Project settings"] { display: block; }'
  document.head.append(style)
  try {
    await act(async () => root.render(<Workspace focusSetting="reviewLimit" onFocused={onFocused} />))
    const toggle = button('Project settings')
    const panel = document.getElementById(toggle.getAttribute('popovertarget'))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(panel.querySelector('[data-review-limit]'))
    expect(onFocused).toHaveBeenCalledOnce()
    await press('Escape', {}, document.activeElement)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  } finally {
    style.remove()
  }
})
