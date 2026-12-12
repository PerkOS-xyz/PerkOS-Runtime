// @vitest-environment jsdom
import { act, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { BoardStore } from '../src/renderer/src/work/activity-store'

const { cardRendered } = vi.hoisted(() => ({ cardRendered: vi.fn() }))
vi.mock('../src/renderer/src/work/BoardMotion', () => ({
  BoardMotion: ({ children }) => children,
  BoardCardMotion: ({ id, children }) => {
    cardRendered(id)
    return <li>{children}</li>
  },
}))

const project = { id: 'desk', name: 'Desk', review: 'reviewer' }
const workflow = {
  ...project,
  boardColumns: [
    { id: 'plan', label: 'Shape', kind: 'plan', seat: 'planner' },
    { id: 'build', label: 'Make', kind: 'build', seat: 'builder' },
    { id: 'review', label: 'Inspect', kind: 'review', seat: 'reviewer' },
    { id: 'approve', label: 'Decide', kind: 'approve' },
    { id: 'done', label: 'Complete', kind: 'done' },
  ],
  team: ['planner', 'builder', 'reviewer'].map(seat => ({ seat, agentName: seat + ' agent' })),
}
const task = { id: 'task', projectId: project.id, name: 'The request', prompt: 'Make it', status: 'Backlog', priority: 'Medium', createdAt: 0, updatedAt: 0 }
const approved = {
  ...task, status: 'Review', result: 'Checks passed',
  reviewApproval: { reviewId: 'verdict', source: 'source', at: 1 },
  reviews: [{ id: 'verdict', state: 'approved', source: 'source', finishedAt: 1 }],
}

let root, host, api
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api = Object.fromEntries(['create', 'update', 'start', 'confirmSplit', 'approve'].map(name => [name, vi.fn().mockResolvedValue(task)]))
  window.perkos = { tasks: api, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const render = (settings, tasks = [task], extra = {}) => act(async () => root.render(
  <ProjectBoard project={settings} tasks={tasks} crews={[]} agents={[]} work={[]} onEdit={() => {}} {...extra} />,
))
const headings = () => [...host.querySelectorAll('.board-col-head > span:first-of-type')].map(el => el.textContent)
const button = (scope, label) => [...scope.querySelectorAll('button')].find(el => (el.getAttribute('aria-label') ?? el.textContent.trim()) === label)
const click = element => act(async () => element.click())
const drop = status => act(async () => {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  event.dataTransfer = { getData: () => task.id }
  host.querySelector('[data-status="' + status + '"]').dispatchEvent(event)
})

it('preserves the default headings and drag behavior', async () => {
  await render(project)
  expect(headings()).toEqual(['Backlog', 'In progress', 'Review', 'Done'])
  expect(host.querySelector('.board-card').draggable).toBe(true)
  await drop('Review')
  expect(api.update).toHaveBeenCalledWith(task.id, { status: 'Review' })
})

it('redraws only the changed card when a board delta arrives', async () => {
  const other = { ...task, id: 'other', name: 'Another request', createdAt: 1 }
  const finished = { ...task, id: 'finished', status: 'Done', createdAt: 2 }
  const boards = new BoardStore(async projectId => ({ type: 'tasks', projectId, revision: 1, tasks: [task, other, finished] }))
  const subscribe = listener => boards.subscribe(project.id, listener)
  const read = () => boards.get(project.id).tasks
  function LiveBoard() {
    return <ProjectBoard project={project} tasks={useSyncExternalStore(subscribe, read)} boards={boards}
      crews={[]} agents={[]} work={[]} onEdit={() => {}} />
  }
  await boards.ensure(project.id)
  await act(async () => root.render(<LiveBoard />))
  cardRendered.mockClear()
  await act(async () => boards.handle({
    type: 'tasks/delta', version: 1, projectId: project.id, revision: 2, added: [], removed: [],
    changed: [{ id: task.id, fields: { name: 'Changed request' }, unset: [] }],
  }))
  expect(host.textContent).toContain('Changed request')
  expect(cardRendered.mock.calls).toEqual([[task.id]])
})

it('keeps build-wait reads ten seconds apart while cards change', async () => {
  vi.useFakeTimers()
  try {
    api.buildWaits = vi.fn(async () => ({}))
    const waiting = { ...task, ownerNode: 'builder' }
    await render(project, [waiting])
    expect(api.buildWaits).toHaveBeenCalledOnce()
    await render(project, [{ ...waiting, dispatchState: 'queued' }])
    await act(async () => vi.advanceTimersByTimeAsync(9_999))
    expect(api.buildWaits).toHaveBeenCalledOnce()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(api.buildWaits).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

function diagnosticReads() {
  const routed = { ...project, router: { nodeId: 'router', moves: true } }
  const waiting = { ...task, id: 'waiting', ownerNode: 'builder' }
  const routedOverview = name => ({
    computer: { id: 'router' },
    projects: [{ id: routed.id, moves: true, whyNot: { router: 'other version' } }],
    statuses: { router: { nodeId: 'router', name, at: Date.now() } },
  })
  const waitStatus = notice => ({ [waiting.id]: { ownerNode: waiting.ownerNode, notice } })
  const routerRead = vi.fn(async () => routedOverview('Original router'))
  const waitRead = vi.fn(async () => waitStatus('Original build wait'))
  window.perkos.nodes = { call: routerRead }
  api.buildWaits = waitRead
  return {
    routerRead, waitRead, routedOverview, waitStatus,
    board: extra => render(routed, [task, waiting], { localId: 'builder', ...extra }),
  }
}

it('pauses both board diagnostic reads when the native window hides and discards late responses', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const initial = Promise.withResolvers()
  const listeners = new Set()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: () => initial.promise,
    onWindowVisible: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
  const show = visible => act(async () => { for (const listener of listeners) listener(visible) })
  const advance = duration => act(async () => vi.advanceTimersByTimeAsync(duration))
  const { routerRead, waitRead, routedOverview, waitStatus, board } = diagnosticReads()
  try {
    await board()
    expect(routerRead).not.toHaveBeenCalled()
    expect(waitRead).not.toHaveBeenCalled()
    await act(async () => initial.resolve(true))
    expect(routerRead).toHaveBeenCalledExactlyOnceWith('router', 'router.overview')
    expect(waitRead).toHaveBeenCalledExactlyOnceWith(project.id)
    expect(host.textContent).toContain('Original router is running an incompatible version')
    expect(host.textContent).toContain('Original build wait')

    const oldRouter = Promise.withResolvers()
    const oldWait = Promise.withResolvers()
    const newRouter = Promise.withResolvers()
    const newWait = Promise.withResolvers()
    routerRead.mockReturnValueOnce(oldRouter.promise).mockReturnValueOnce(newRouter.promise)
    waitRead.mockReturnValueOnce(oldWait.promise).mockReturnValueOnce(newWait.promise)
    await advance(15_000)
    expect(routerRead).toHaveBeenCalledTimes(2)
    expect(waitRead).toHaveBeenCalledTimes(2)
    await show(false)
    await advance(15_000)
    await show(true)
    await advance(10_000)
    expect(routerRead).toHaveBeenCalledTimes(2)
    expect(waitRead).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('Original router is running an incompatible version')
    expect(host.textContent).toContain('Original build wait')

    await act(async () => {
      oldRouter.resolve(routedOverview('Stale router'))
      oldWait.resolve(waitStatus('Stale build wait'))
    })
    expect(routerRead).toHaveBeenCalledTimes(3)
    expect(waitRead).toHaveBeenCalledTimes(3)
    expect(host.textContent).not.toMatch(/Stale router|Stale build wait/)
    expect(host.textContent).toContain('Original build wait')
    await act(async () => {
      newRouter.resolve(routedOverview('Current router'))
      newWait.resolve(waitStatus('Current build wait'))
    })
    expect(host.textContent).toContain('Current router is running an incompatible version')
    expect(host.textContent).toContain('Current build wait')
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('refreshes board reads after showing the browser tab and skips them off the board', async () => {
  vi.useFakeTimers()
  let visible = false
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden')
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !visible)
  const show = value => act(async () => {
    visible = value
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const advance = duration => act(async () => vi.advanceTimersByTimeAsync(duration))
  const { routerRead, waitRead, board } = diagnosticReads()
  const workloadRead = vi.fn(async () => ({ computers: [] }))
  window.perkos.home = { workload: workloadRead }
  window.perkos.knowledge = { notes: async () => [], overview: async () => '', scopes: async () => [] }
  window.perkos.nodes.call = (node, method, args) => method === 'knowledge.privateSync'
    ? Promise.resolve({ label: 'open', computers: [], revoked: [], removed: [], failures: [] })
    : routerRead(node, method, args)
  const expectReads = count => {
    for (const read of [routerRead, waitRead, workloadRead]) expect(read).toHaveBeenCalledTimes(count)
  }
  try {
    await board()
    await advance(32_000)
    expectReads(0)
    await show(true)
    expectReads(1)

    await show(false)
    await advance(32_000)
    expectReads(1)
    await show(true)
    expectReads(2)

    await board({ knowledge: true })
    expect(host.querySelector('.board-columns')).toBeNull()
    await advance(32_000)
    expectReads(2)
    await board()
    expectReads(3)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('shows the desk order and owners and opens the entry form without assignment or status changes', async () => {
  await render(workflow)
  expect(headings()).toEqual(['Shape', 'Make', 'Inspect', 'Decide', 'Complete'])
  expect([...host.querySelectorAll('.board-col-head small')].map(el => el.textContent))
    .toEqual(['planner agent', 'builder agent', 'reviewer agent', 'Person', 'System'])
  expect(host.querySelector('.board-columns').style.getPropertyValue('--board-tracks')).toBe('5')
  expect(host.querySelector('[data-status="plan"] .board-card').draggable).toBe(false)
  await drop('approve')
  expect(api.update).not.toHaveBeenCalled()
  expect(host.querySelectorAll('.board-add')).toHaveLength(1)
  await click(host.querySelector('.board-add'))
  expect(host.querySelector('#task-status').disabled).toBe(true)
  expect(host.querySelector('#task-status').selectedOptions[0].textContent).toBe('Shape')
  expect(host.querySelector('#task-agent')).toBeNull()
  await act(async () => {
    const input = host.querySelector('#task-name')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'New request')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(button(host, 'Add task'))
  expect(api.create).toHaveBeenCalledExactlyOnceWith(
    { projectId: project.id, name: 'New request', prompt: '', priority: 'Medium', parents: [] },
    expect.stringMatching(/^[a-f0-9]{32}$/),
  )
})

it('uses Build as the entry on a desk without planning', async () => {
  const settings = { ...workflow, boardColumns: workflow.boardColumns.slice(1) }
  await render(settings)
  expect(headings()).toEqual(['Make', 'Inspect', 'Decide', 'Complete'])
  expect(host.querySelector('.board-columns').style.getPropertyValue('--board-tracks')).toBe('4')
  expect(host.querySelector('[data-status="build"] .board-card')).not.toBeNull()
  await click(host.querySelector('.board-card-open'))
  await click(button(host, 'Start build'))
  expect(api.start).toHaveBeenCalledExactlyOnceWith(task.id)
  expect(api.update).not.toHaveBeenCalled()
})

it.each([false, true])('confirms the displayed split and approves current evidence (compact %s)', async compact => {
  const planning = { state: 'split', attemptId: 'attempt', revision: 'revision', slices: [
    { name: 'First slice', prompt: 'Build the form', acceptance: 'Form tests pass', files: ['form.ts'] },
    { name: 'Second slice', prompt: 'Build the list', acceptance: 'List tests pass', files: ['list.ts'] },
  ] }
  await render(workflow, [{ ...task, planning }])
  if (compact) await click(button(host, 'Compact view'))
  await click(host.querySelector(compact ? '.board-compact-task' : '.board-card-open'))
  const dialog = host.querySelector('[role="dialog"]')
  expect(dialog.querySelector('ol').textContent).toMatch(/First slice.*Second slice/)
  expect(dialog.textContent).toContain('form.ts')
  await click(button(dialog, 'Confirm split'))
  expect(api.confirmSplit).toHaveBeenCalledExactlyOnceWith(task.id, 'attempt', 'revision')
  await render(workflow, [{ ...approved, editedAt: 2 }])
  expect(host.querySelector('[data-status="review"] .board-card')).not.toBeNull()
  expect(button(host, 'Approve')).toBeUndefined()
  await render(workflow, [approved])
  await click(button(host.querySelector('[data-status="approve"]'), 'Approve'))
  expect(api.approve).toHaveBeenCalledExactlyOnceWith(task.id)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
})

it('opens the saved delivery in Review from a board approval control', async () => {
  const saved = { ...approved, attempt: { runId: 'saved', runNumber: 2 },
    reviews: approved.reviews.map(review => ({ ...review, nodeName: 'Studio', agentName: 'Reviewer' })),
    folderDeliveries: [
    { runId: 'saved', attempt: 2, copiedOn: 'studio', omitted: 0, files: [{ path: 'report.md', size: 1, sha256: '1'.repeat(64), stored: true }] },
  ] }
  await render(workflow, [saved])
  const approvalColumn = host.querySelector('[data-status="approve"]')
  expect(button(approvalColumn, 'Approve')).toBeUndefined()
  await click(button(approvalColumn, 'Open review'))
  expect(api.approve).not.toHaveBeenCalled()
  expect(host.querySelector('[role="dialog"]').textContent).toContain('Declared files at hand-in · Attempt 2')
})

it('retries planning with the person’s answer', async () => {
  const planning = { state: 'clarification', notice: 'Which format?', attemptId: 'attempt', revision: 'revision' }
  await render(workflow, [{ ...task, planning }])
  expect(host.querySelector('.board-card').textContent).toContain(planning.notice)
  await click(host.querySelector('.board-card-open'))
  await act(async () => {
    const prompt = host.querySelector('#task-prompt')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(prompt, 'Make it as CSV')
    prompt.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(button(host, 'Save and retry planning'))
  expect(api.update).toHaveBeenCalledExactlyOnceWith(task.id, { name: task.name, prompt: 'Make it as CSV', parents: [] })
  expect(api.start).toHaveBeenCalledExactlyOnceWith(task.id)
})

it.each([false, true])('opens archived workflow cards read only (compact %s)', async compact => {
  const old = { id: 'old', number: 1, startedAt: 0, closedAt: 1 }
  const current = { id: 'current', number: 2, startedAt: 1 }
  await render({ ...workflow, cycles: [old, current], currentCycleId: current.id },
    [{ ...approved, cycleId: old.id }])
  await click(button(host, 'Cycle'))
  await click(host.querySelector('[role="listbox"][aria-label="Cycle"] [role="option"]'))
  if (compact) await click(button(host, 'Compact view'))
  expect(host.querySelector('.board-card').draggable).toBe(false)
  expect(host.querySelector('.board-add')).toBeNull()
  await click(host.querySelector(compact ? '.board-compact-task' : '.board-card-open'))
  expect(host.querySelector('[aria-label="Past cycle task"]').textContent).toContain('Read only · Decide')
  expect(button(host, 'Approve')).toBeUndefined()
})
