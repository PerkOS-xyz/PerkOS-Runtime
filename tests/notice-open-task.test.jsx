// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => <div>Knowledge content</div> }))
vi.mock('../src/renderer/src/chat/TerminalPanel', () => ({
  TerminalPanel: ({ onClose }) => <div className="terminal-panel"><button onClick={onClose}>Close terminal</button></div>,
}))
vi.mock('../src/renderer/src/work/Dialogs', () => ({
  STATUSES: ['Backlog', 'In progress', 'Review', 'Done'],
  TaskDialog: ({ task }) => <div role="dialog" data-task={task?.id} />,
}))

const noop = () => {}
const project = { id: 'B', name: 'B', goal: 'goal' }
const task = (id, projectId) => ({ id, projectId, name: id, prompt: '', status: 'Review', priority: 'Medium', createdAt: 0, updatedAt: 0 })
const open = { taskIds: ['b1'], version: 1 }
let host, root

const render = tasks => act(async () => root.render(
  <ProjectBoard project={project} open={open} tasks={tasks} agents={[]} crews={[]} work={[]} onEdit={noop} />))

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

it('opens the task once the project’s tasks replace the previous project’s', async () => {
  await render([task('a1', 'A')])
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await render([task('b1', 'B'), task('b2', 'B')])
  expect(host.querySelector('[role="dialog"]')?.getAttribute('data-task')).toBe('b1')
})

it('acts on a notice click once, even when the board is mounted again', async () => {
  const { useState } = await import('react')
  const tasks = [task('b1', 'B'), task('b2', 'B')]
  const used = []
  // Like App: the request is cleared once the board reports it used.
  function Host({ shown }) {
    const [request, setRequest] = useState(open)
    return shown
      ? <ProjectBoard project={project} {...(request === undefined ? {} : { open: request })} onOpened={version => { used.push(version); setRequest(undefined) }} tasks={tasks} agents={[]} crews={[]} work={[]} onEdit={noop} />
      : <div />
  }
  await act(async () => root.render(<Host shown />))
  expect(host.querySelector('[role="dialog"]')?.getAttribute('data-task')).toBe('b1')
  expect(used).toEqual([1])
  await act(async () => root.render(<Host shown={false} />))
  await act(async () => root.render(<Host shown />))
  expect(host.querySelector('[role="dialog"]')).toBeNull()
})

it('opens the task when the tasks arrive after an empty board', async () => {
  await render([])
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await render([task('b1', 'B'), task('b2', 'B')])
  expect(host.querySelector('[role="dialog"]')?.getAttribute('data-task')).toBe('b1')
})

it('shows task questions in board notifications and leaves rule proposals to Home', async () => {
  const question = { id: 'question', to: 'person', kind: 'question', taskId: 'b1', text: 'Which checks should run?' }
  const rule = { ...question, id: 'rule', text: 'Record test results.', action: { kind: 'accept-rule', label: 'Accept', rule: 'Record test results.' } }
  window.perkos.coordination.get = async () => ({ messages: [question, rule] })
  await act(async () => root.render(
    <ProjectBoard project={project} open={{ taskIds: [], notifications: true, version: 1 }}
      tasks={[task('b1', 'B')]} agents={[]} crews={[]} work={[]} onEdit={noop} />))
  expect(host.textContent).toContain(question.text)
  expect(host.textContent).not.toContain(rule.text)
})
