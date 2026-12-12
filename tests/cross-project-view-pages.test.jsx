// @vitest-environment jsdom
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// On case-insensitive filesystems, an extensionless import can resolve to crossProjectViews.ts.
import { MyAgentsWorkView, MyTasksView } from '../src/renderer/src/work/CrossProjectViews.tsx'

const cafe = { id: 'cafe', label: 'Launch', context: 'Cafe' }
const studio = { id: 'studio', label: 'Launch', context: 'Studio' }
const here = { id: 'here', label: 'This computer' }
const away = { id: 'away', label: 'Workshop' }
const local = { kind: 'local', projectId: cafe.id, orgId: 'org', taskId: 'one' }
const remote = { kind: 'remote', computer: away.label }
const groups = [
  { project: studio, rows: [{ id: 'one', title: 'Print signs', computer: away, target: remote }] },
  { project: cafe, rows: [
    { id: 'done', title: 'Plan launch', completed: true, createdByPerson: true },
    { id: 'one', title: 'Approve menu', code: 'CA-1', column: 'Review', computer: here,
      createdByPerson: true, decision: { since: 2 }, target: local, nextAction: 'Review the draft' },
    { id: 'merge', title: 'Resume merge', projectDecision: true, decision: { since: 1 },
      target: { kind: 'local', projectId: cafe.id, orgId: 'org' } },
  ] },
]
const initial = { projectId: '', computerId: '' }
let root
let container

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

function render(View, props) {
  function Window() {
    const [filters, setFilters] = useState(initial)
    return <View projects={[cafe, studio]} computers={[here, away]} onNavigate={() => {}}
      filters={filters} onFiltersChange={setFilters} {...props} />
  }
  act(() => root.render(<Window />))
}

function select(label, value) {
  const input = [...container.querySelectorAll('select')].find(input => input.labels[0].firstChild.textContent === label)
  act(() => {
    input.value = value
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function click(text, tag = 'button') {
  const element = [...container.querySelectorAll(tag)].find(node => node.textContent === text)
  expect(element).toBeDefined()
  act(() => element.click())
}

it('groups decisions first, collapses completed tasks, and combines and clears task filters', () => {
  render(MyTasksView, { groups })
  expect([...container.querySelectorAll('h2')].map(node => node.textContent)).toEqual(['Launch Cafe', 'Launch Studio'])
  expect([...container.querySelectorAll('select:first-of-type option')].map(node => node.textContent))
    .toContain('Launch · Studio')
  expect(container.textContent.indexOf('Resume merge')).toBeLessThan(container.textContent.indexOf('Approve menu'))
  expect(container.textContent).toContain('Created by you')
  expect(container.textContent).toContain('Needs your decision')
  expect(container.querySelector('details:not([open]) > summary').textContent).toBe('Completed (1)')
  click('Completed (1)', 'summary')
  expect(container.querySelector('details[open]').textContent).toContain('Plan launch')

  select('Project', cafe.id)
  expect(container.textContent).not.toContain('Print signs')
  select('Computer', away.id)
  expect(container.querySelector('[role=status]').textContent).toContain('No results match these filters.')
  select('Computer', 'unassigned')
  expect(container.textContent).not.toContain('Resume merge')
  expect(container.textContent).toContain('Completed (1)')
  click('Clear filters')
  expect([...container.querySelectorAll('select')].map(input => input.value)).toEqual(['', ''])
  expect(container.textContent).toContain('Print signs')
})

it('delegates local tasks and project decisions and opens remote summaries inline', () => {
  const onNavigate = vi.fn()
  render(MyTasksView, { groups, onNavigate })
  click('CA-1 Approve menu')
  click('Resume merge')
  expect(onNavigate.mock.calls).toEqual([[local], [groups[1].rows[2].target]])
  click('Print signs', 'summary')
  const summary = container.querySelector('details[open]')
  expect(summary.textContent).toContain('Read-only summary.')
  expect(summary.textContent).toContain('Workshop')
  expect(summary.querySelector('button')).toBeNull()
  expect(onNavigate).toHaveBeenCalledTimes(2)
})

it('filters agent runs, handles unavailable activity, and ticks elapsed time from the start', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const onNavigate = vi.fn()
  const working = { id: 'work', title: 'Approve menu', project: cafe, state: 'working', startedAt: 72_000, target: local }
  const agents = [
    { id: 'idle', name: 'Idle agent', computer: here, availability: 'available', runs: [] },
    { id: 'off', name: 'Offline agent', computer: away, availability: 'offline', runs: [working] },
    { id: 'missing', name: 'Unknown agent', computer: away, availability: 'unavailable', runs: [] },
    { id: 'worker', name: 'Working agent', computer: here, availability: 'available', runs: [
      working,
      { id: 'review', title: 'Peer review', project: cafe, state: 'working', phase: 'review' },
      { id: 'checks', title: 'Verify signs', project: studio, state: 'working', phase: 'checks',
        startedAt: 103_000, target: remote, nextAction: 'Confirm the print proof' },
    ] },
    { id: 'worker', name: 'Queued agent', computer: away, availability: 'available', runs: [
      { id: 'queue', title: 'Print signs', project: studio, state: 'queued', startedAt: 1 },
    ] },
  ]
  render(MyAgentsWorkView, { agents, onNavigate })
  expect([...container.querySelectorAll('h2')].slice(0, 2).map(node => node.textContent))
    .toEqual(['Working agent This computer', 'Queued agent Workshop'])
  expect(container.textContent).toContain('Building')
  expect(container.textContent).toContain('Reviewing')
  expect(container.textContent).toContain('Checking')
  expect(container.textContent).toContain('Queued')
  expect(container.textContent).toContain('No active task')
  expect(container.textContent).toContain('Activity unavailable')
  const offline = [...container.querySelectorAll('h2')].find(node => node.textContent.startsWith('Offline agent')).parentElement
  expect(offline.querySelector('p').textContent).toBe('Offline')
  expect(offline.textContent).not.toContain('Approve menu')
  expect(container.textContent.match(/\d+ s elapsed/g)).toEqual(['28 s elapsed', '0 s elapsed'])
  act(() => vi.advanceTimersByTime(1000))
  expect(container.textContent).toContain('29 s elapsed')
  click('Approve menu')
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith(local)
  click('Verify signs', 'summary')
  expect(container.querySelector('details[open]').textContent).toContain('Workshop')
  expect(container.querySelector('details[open]').textContent).toContain('Confirm the print proof')

  select('Project', studio.id)
  expect(container.textContent).not.toContain('Approve menu')
  expect(container.textContent).not.toContain('Idle agent')
  select('Computer', away.id)
  expect(container.textContent).toContain('Print signs')
  expect(container.textContent).not.toContain('Verify signs')
  click('Clear filters')
  expect(container.textContent).toContain('Idle agent')
  expect(container.textContent).toContain('Approve menu')
})

it('updates elapsed labels without rendering stable agent and task rows again', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const readTitle = vi.fn(value => value)
  const agents = Array.from({ length: 48 }, (_, index) => ({
    id: `agent-${index}`, name: `Agent ${index}`, computer: here, availability: 'available',
    runs: [
      { id: 'active', get title() { return readTitle('Active task') }, project: cafe, state: 'working', startedAt: 95_000 },
      { id: 'waiting', get title() { return readTitle('Queued task') }, project: cafe, state: 'queued' },
    ],
  }))

  render(MyAgentsWorkView, { agents })
  expect(readTitle).toHaveBeenCalledTimes(96)
  expect(vi.getTimerCount()).toBe(1)
  expect(container.textContent).toContain('5 s elapsed')
  readTitle.mockClear()

  for (let tick = 0; tick < 5; tick++) act(() => vi.advanceTimersByTime(1000))

  expect(container.textContent).toContain('10 s elapsed')
  expect(readTitle).not.toHaveBeenCalled()
})

it('pauses the elapsed display when the native window hides and catches up when shown', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  let nativeVisibility
  vi.stubGlobal('runtimeLifecycle', {
    onWindowVisible: listener => {
      nativeVisibility = listener
      return () => {}
    },
  })
  try {
    const run = { id: 'work', title: 'Approve menu', project: cafe, state: 'working', startedAt: 95_000 }
    const agents = [{ id: 'worker', name: 'Working agent', computer: here, availability: 'available', runs: [run] }]
    render(MyAgentsWorkView, { agents })
    expect(container.textContent).toContain('5 s elapsed')

    act(() => nativeVisibility(false))
    expect(document.visibilityState).toBe('visible')
    act(() => vi.advanceTimersByTime(5000))
    expect(container.textContent).toContain('5 s elapsed')

    act(() => nativeVisibility(true))
    expect(container.textContent).toContain('10 s elapsed')
    act(() => vi.advanceTimersByTime(1000))
    expect(container.textContent).toContain('11 s elapsed')
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([
  [MyTasksView, { groups: [] }, { groups }, 'No tasks to show.', 'Loading tasks'],
  [MyAgentsWorkView, { agents: [] }, { agents: [{ id: 'idle', name: 'Idle agent', computer: here,
    availability: 'available', runs: [] }] }, 'No agents to show.', 'Loading agent activity'],
])('distinguishes loading, partial results and a successful empty result', (View, empty, populated, message, loading) => {
  const status = () => container.querySelector('[role=status]').textContent
  const issues = ['Workshop roster unavailable', 'Studio decisions unavailable']
  render(View, { ...empty, loading: true })
  expect(status()).toContain(loading)
  expect(status()).not.toContain(message)
  render(View, { ...empty, issues })
  expect(status()).toContain(issues[0])
  expect(status()).toContain(issues[1])
  expect(status()).toContain('No results in the available data.')
  expect(status()).not.toContain(message)
  render(View, { ...populated, issues })
  expect(status()).toContain(issues[0])
  expect(status()).not.toContain('No results')
  render(View, empty)
  expect(status()).toBe(message)
})
