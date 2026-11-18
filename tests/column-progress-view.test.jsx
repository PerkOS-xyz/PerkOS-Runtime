// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { reviewLabel, reviewLine } from '../src/shared/column-progress'
import { needsYou } from '../src/shared/needs-you'
import { board, crews, now, project, task, tasks } from './fixtures/column-progress-board'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({
  BoardMotion: ({ children }) => children,
  BoardCardMotion: ({ children }) => <li>{children}</li>,
}))
vi.mock('../src/renderer/src/work/CardActivity', () => ({ CardActivity: () => null }))

let host, root, event
const render = (settings = {}, rows = tasks, computers = crews) => act(async () =>
  root.render(<ProjectBoard project={{ ...project, ...settings }} tasks={rows} crews={computers} agents={[]} work={[]} onEdit={() => {}} />))
const col = status => host.querySelector(`[data-status="${status}"]`)
const line = status => col(status).querySelector('.column-progress')
const review = () => line('Review')
const caption = () => review().querySelector('.column-progress-caption').textContent
const divider = () => review().querySelector('.column-progress-divider')
const advance = ms => act(async () => vi.advanceTimersByTime(ms))
const moves = status => line(status).querySelector('.column-progress-moves').textContent

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: listener => { event = listener; return () => {} } }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('renders only the current work and Review lines in both views and uses the model’s accessible name', async () => {
  await render()
  const checkLines = () => {
    for (const status of ['In progress', 'Review']) {
      expect(col(status).querySelectorAll('.column-progress')).toHaveLength(1)
      expect(col(status).querySelector('header').nextElementSibling).toBe(line(status))
      expect(line(status).getAttribute('role')).toBe('img')
      expect(line(status).hasAttribute('tabindex')).toBe(false)
      expect(line(status).hasAttribute('aria-live')).toBe(false)
    }
    expect(line('Backlog')).toBeNull()
    expect(line('Done')).toBeNull()
  }
  checkLines()
  expect(caption()).toBe('REVIEW 5/10 · MERGE 5/20')
  const input = { project, tasks, states: new Map(), needsYou: needsYou(project, tasks) }
  expect(review().getAttribute('aria-label')).toBe(reviewLabel(reviewLine(input)))
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  checkLines()
  const cycle = host.querySelector('select[aria-label="Cycle"]')
  await act(async () => {
    cycle.value = 'earlier'
    cycle.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(host.querySelectorAll('.column-progress')).toHaveLength(0)
})

it('draws cells in crews order with this computer first and agrees with both Compact heads', async () => {
  await render({}, tasks, [crews[1], crews[0], crews[2]])
  const work = line('In progress')
  expect([...work.querySelectorAll('[data-computer]')].map(group => group.dataset.computer)).toEqual(['local', 'laptop', 'office'])
  expect(work.querySelector('.column-progress-name').textContent).toBe('◆ Studio')
  expect([...work.querySelectorAll('.column-progress-cell')].map(cell => cell.dataset.state)).toEqual(['moving', 'waiting', 'you'])
  expect(work.querySelectorAll('.column-progress-dot[data-state="running"]')).toHaveLength(1)
  expect(work.querySelectorAll('.column-progress-dot[data-state="queued"]')).toHaveLength(1)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  for (const status of ['In progress', 'Review']) {
    const kinds = board.filter(item => item.task.status === status).map(item => item.kind)
    const head = col(status).querySelector('.compact-breakdown')
    const total = kind => kinds.filter(value => value === kind).length
    for (const kind of new Set(kinds)) {
      expect(head.textContent).toContain(`${total(kind)} ${kind === 'attention' ? 'needs you' : kind}`)
    }
    expect(line(status).querySelectorAll('.column-progress-cell[data-state="you"]')).toHaveLength(total('attention'))
    expect(line(status).querySelectorAll('.column-progress-cell:not([data-state="you"])')).toHaveLength(kinds.length - total('attention'))
  }
})

it('updates the Review hairline immediately and waits 20 seconds before showing state words', async () => {
  const nine = [...tasks, ...Array.from({ length: 4 }, (_, i) => task(200 + i, 'Review'))]
  const ten = [...nine, task(204, 'Review')]
  await render({}, nine)
  expect(review().style.getPropertyValue('--progress-divider')).toBe('2px')
  expect(caption()).not.toContain('1 place left')
  await advance(19_999)
  expect(caption()).not.toContain('1 place left')
  await advance(1)
  expect(caption()).toContain('1 place left')
  await render({}, ten)
  expect(review().style.getPropertyValue('--progress-divider')).toBe('3px')
  expect(caption()).not.toContain('◷ held')
  await advance(19_999)
  expect(caption()).not.toContain('◷ held')
  await advance(1)
  expect(caption()).toContain('◷ held')
  await render({ autoRun: false }, ten)
  await advance(21_000)
  expect(caption()).not.toContain('◷ held')
  await render({ reviewLimit: 0 }, ten)
  expect(divider()).toBeNull()
  expect(review().querySelectorAll('.column-progress-room')).toHaveLength(0)
  expect(caption()).toBe('REVIEW 10 · MERGE 5')
})

it('lights just the matching card while pointing at a cell in either view', async () => {
  await render()
  for (const compact of [false, true]) {
    if (compact) await act(async () => host.querySelector('[aria-label="Compact view"]').click())
    const cell = line('In progress').querySelector('.column-progress-cell[data-state="moving"]')
    expect(cell.title).toContain('TASK-107 Runtime task 107')
    await act(async () => cell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    const lit = host.querySelectorAll('.board-card[data-lit]')
    expect(lit).toHaveLength(1)
    expect(lit[0].querySelector('.board-card-name').textContent).toBe('TASK-107 Runtime task 107')
    await act(async () => cell.dispatchEvent(new MouseEvent('pointerout', { bubbles: true })))
    expect(host.querySelector('.board-card[data-lit]')).toBeNull()
  }
})

it('counts direct and linked milestones, shows still for a populated column, and resets on project switch', async () => {
  await render()
  expect(moves('In progress')).toBe('→10 / 1 H')
  event({ type: 'task/milestone', projectId: project.id, taskId: 'direct', milestone: 'finished', at: now })
  event({ type: 'node/event', nodeId: 'laptop',
    event: { type: 'task/milestone', projectId: project.id, taskId: 'linked', milestone: 'sent-back', at: now } })
  await advance(60_000)
  expect(moves('In progress')).toBe('→11 / 1 H')
  expect(moves('Review')).toBe('✓1 ↩1')
  await advance(46 * 60_000)
  expect(moves('In progress')).toBe('◷ 47m / STILL')
  expect(moves('Review')).toBe('◷ 47m / STILL')
  await render({ id: 'other' }, [])
  expect(moves('In progress')).toBe('→0 / 1 H')
  expect(moves('Review')).toBe('✓0 ↩0')
})

it('shows an online empty computer’s idle word at three minutes', async () => {
  const idle = { ...crews[2], nodeId: 'idle', offline: false }
  await render({}, tasks, [...crews, idle])
  const group = () => line('In progress').querySelector('[data-computer="idle"]')
  expect(group().querySelector('.column-progress-stub')).not.toBeNull()
  await advance(179_999)
  expect(group().textContent).toBe('')
  await advance(1)
  expect(group().textContent).toBe('◌ Office')
})

it('debounces a computer already idle on open and names a hold in the merge queue', async () => {
  const idle = { ...crews[2], nodeId: 'idle', offline: false }
  const done = task(205, 'Done', { ownerNode: 'idle', statusAt: now - 5 * 60_000 })
  const queued = Array.from({ length: 15 }, (_, i) => task(210 + i, 'Review', { dispatchState: 'awaiting_merge' }))
  await render({}, [...tasks, done, ...queued], [...crews, idle])
  const group = () => line('In progress').querySelector('[data-computer="idle"]')
  expect(review().style.getPropertyValue('--progress-divider')).toBe('3px')
  expect(caption()).toBe('REVIEW 5/10 · MERGE 20/20')
  expect(group().textContent).toBe('')
  await advance(20_000)
  expect(caption()).toBe('REVIEW 5/10 · MERGE 20/20 ◷ held')
  expect(review().querySelector('.column-progress-caption [data-warn="true"]').textContent).toContain('MERGE 20/20 ◷ held')
  expect(group().textContent).toBe('◌ Office')
})

it('collapses room, narrows the cells, and counts the overflow in a narrow Review line', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return { width: this.classList.contains('column-progress-ruler') ? 60 : 138 }
  })
  const extraMerge = Array.from({ length: 70 }, (_, i) => task(300 + i, 'Review', { dispatchState: 'awaiting_merge' }))
  await render({ reviewLimit: 50 }, [...tasks, ...extraMerge])
  expect(review().style.getPropertyValue('--progress-cell')).toBe('2px')
  expect(review().style.getPropertyValue('--progress-gap')).toBe('1px')
  expect(review().querySelectorAll('.column-progress-room-bar')).toHaveLength(1)
  const visible = review().querySelectorAll('.column-progress-cell').length
  expect(review().querySelector('.column-progress-more').textContent).toBe(`+${80 - visible}`)
  expect(caption()).toBe('REVIEW 5/50')
})
