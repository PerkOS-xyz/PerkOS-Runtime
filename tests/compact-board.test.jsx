// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { compactTaskState } from '../src/renderer/src/work/CompactTask'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/work/CardActivity', () => ({ CardActivity: () => <span>Working</span> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ STATUSES: ['Backlog', 'In progress', 'Review', 'Done'], TaskDialog: ({ task }) => <div role="dialog">{task.name}</div> }))
const project = { id: 'p', name: 'Board', goal: '', review: 'agent' }
const task = { id: 't', projectId: 'p', code: 'TASK-42', name: 'A full task title', prompt: '', status: 'Backlog', priority: 'High', createdAt: 0, updatedAt: 0 }
const crews = [{ nodeId: 'local', short: 'Mac Studio', local: true, agents: [{ id: 'a', name: 'Codex Four' }] }]

it('uses short labels for waiting, working, queued, reviewing, merging, attention and merged work', () => {
  const state = (patch, run, blockers, asked) => compactTaskState(project, { ...task, ...patch }, crews, run, blockers, asked)
  expect(state({}, undefined, [{ code: 'TASK-41' }]).label).toBe('waiting TASK-41')
  expect(state({ agentId: 'a', dispatchState: 'working' }).label).toBe('Codex · Mac Studio')
  expect(state({ dispatchState: 'queued' }).kind).toBe('queued')
  expect(state({ status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing' }] }).label).toBe('reviewing')
  expect(state({ status: 'Review', dispatchState: 'awaiting_merge' }).label).toBe('merging')
  expect(state({ status: 'Review' }).label).toBe('needs you')
  expect(state({ status: 'Review', mergeRequest: { state: 'ready' } }).label).toBe('needs you')
  expect(state({}, undefined, [], true).kind).toBe('attention')
  expect(state({ status: 'Done', pr: 'https://github.com/a/b/pull/288' }).label).toBe('merged PR #288')
  expect(state({ status: 'Review', reviewNotice: 'Merged by Sparky', pr: 'https://github.com/a/b/pull/288' }).label).toBe('merged PR #288')
})

let root, host
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  host?.remove()
  root = undefined
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('switches and remembers each project, counts queues, limits Done, opens tasks and moves focus', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const tasks = [task, { ...task, id: 'wait', parents: ['t'] }, { ...task, id: 'work', status: 'In progress', agentId: 'a', dispatchState: 'working' }, { ...task, id: 'queue', status: 'In progress', dispatchState: 'queued' }, { ...task, id: 'review', status: 'Review' }, ...Array.from({ length: 37 }, (_, i) => ({ ...task, id: `done-${i}`, name: `Done ${i}`, status: 'Done', updatedAt: i }))]
  const render = async (p = project) => act(async () => root.render(<ProjectBoard project={p} tasks={tasks.map(t => ({ ...t, projectId: p.id }))} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const click = async el => act(async () => el.click())
  const toggle = () => host.querySelector('[aria-label="Compact view"]')
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  expect(host.querySelectorAll('.board-card')).toHaveLength(42)
  await click(toggle())
  expect(toggle().textContent).toBe('Full')
  const column = status => host.querySelector(`[data-status="${status}"]`)
  expect(column('In progress').querySelector('header').textContent).toContain('In progress2· 1 working · 1 queued')
  expect(column('Backlog').querySelector('header').textContent).toContain('2· 1 waiting')
  expect(column('Done').querySelectorAll('.board-compact-task')).toHaveLength(10)
  expect(column('Done').querySelector('.compact-title').textContent).toBe('Done 36')
  expect(column('Done').textContent).toContain('Show all 37')
  expect(column('Review').querySelector('[data-needs-you="true"]').textContent).toContain('needs you')
  const rows = column('Backlog').querySelectorAll('.board-compact-task')
  expect(rows[0].querySelector('.compact-title').title).toBe(task.name)
  expect(rows[0].querySelector('.compact-status').dataset.priority).toBe('High')
  rows[0].focus()
  await act(async () => rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  expect(document.activeElement).toBe(rows[1])
  await act(async () => rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })))
  expect(document.activeElement).toBe(rows[0])
  await click(rows[0])
  expect(host.querySelector('[role="dialog"]').textContent).toBe(task.name)
  await click([...column('Done').querySelectorAll('button')].find(b => b.textContent === 'Show all 37'))
  expect(column('Done').querySelectorAll('.board-compact-task')).toHaveLength(37)
  await render({ ...project, id: 'other' })
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  await act(async () => root.unmount()); root = createRoot(host)
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  await click(toggle())
  expect(host.querySelectorAll('.board-card')).toHaveLength(42)
})
