// @vitest-environment jsdom
import React, { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BoardStore } from '../src/renderer/src/work/activity-store'
import { useCrossProjectViews } from '../src/renderer/src/work/useCrossProjectViews'

const local = { nodeId: undefined, orgId: 'local-business' }
const alpha = { nodeId: 'alpha', orgId: 'alpha-business' }
const beta = { nodeId: 'beta', orgId: 'beta-business' }
const project = (projectId, ...nodes) => ({ projectId, name: projectId, orgId: nodes[0].orgId, nodes })
const node = (id, state = 'online') => ({ id, name: id, state, linkedAt: 1 })
const card = name => ({ id: name, name })
const board = (projectId, name, revision = 1) => ({ type: 'tasks', projectId, revision, epoch: 'epoch', tasks: [card(name)] })
const decisions = name => ({ at: 1, items: [{ name, personAction: 'Decide' }] })
const run = { agentId: 'agent', projectId: 'shared', taskId: 'task', state: 'working', text: '' }
const roster = { bots: [{ id: 'agent', name: 'Agent' }], runtimes: [] }
const fail = () => Promise.reject(new Error('unavailable'))
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

let root, container, current, input, api, listeners

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers()
  vi.setSystemTime(0)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  listeners = new Set()
  input = { enabled: true, projects: [], nodes: [], localId: 'here', localName: 'Here',
    teams: { alpha: roster }, bots: [{ id: 'local', name: 'Local' }], work: [run] }
  api = {
    tasks: { snapshot: vi.fn(async id => board(id, 'local card')), list: vi.fn(async () => []) },
    projects: { sparky: { decisions: vi.fn(async () => decisions('local decision')) } },
    nodes: { call: vi.fn(async (id, method, [projectId] = []) => {
      if (method === 'tasks.work') return [run]
      if (method === 'tasks.snapshot') return board(projectId, id + ' card')
      if (method === 'projects.sparky.decisions') return decisions(id + ' decision')
      throw new Error('Unexpected read ' + method)
    }) },
    onEvent: vi.fn(listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
  }
  input.boards = new BoardStore(async (id, nodeId) => nodeId === undefined
    ? api.tasks.snapshot(id) : api.nodes.call(nodeId, 'tasks.snapshot', [id]))
  vi.stubGlobal('perkos', api)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function Harness({ input }) {
  current = useCrossProjectViews(input)
  return null
}

async function render(update = {}, onRender) {
  input = { ...input, ...update }
  const view = <Harness input={input} />
  await act(async () => { root.render(onRender ? <Profiler id="cross-project" onRender={onRender}>{view}</Profiler> : view) })
}

const send = event => act(async () => {
  input.boards.handle(event)
  for (const listener of listeners) listener(event)
})
const tick = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const refresh = () => act(async () => { current.refresh() })
const snapshotProject = id => current.snapshot.projects.find(row => row.project.projectId === id)
const computer = id => current.snapshot.computers.find(row => row.id === id)

it('reuses a loaded local board and tries remote-only members in ID order', async () => {
  const remote = api.nodes.call.getMockImplementation()
  api.nodes.call.mockImplementation((id, method, projectId) => {
    if (id === 'alpha' && method.startsWith('tasks.') && method !== 'tasks.work') return fail()
    return remote(id, method, projectId)
  })
  await input.boards.ensure('shared')
  await render({
    projects: [project('shared', alpha, local), project('remote', beta, alpha)],
    nodes: [node('beta'), node('alpha')],
    orgs: [{ id: beta.orgId, name: 'Beta business' }],
  })
  expect(snapshotProject('shared')).toMatchObject({
    sourceComputerId: 'here', board: { tasks: [card('local card')] }, decisions: decisions('local decision').items,
  })
  expect(snapshotProject('remote')).toMatchObject({
    sourceComputerId: 'beta', businessName: 'Beta business',
    board: { tasks: [card('beta card')] }, decisions: decisions('beta decision').items,
  })
  expect(api.nodes.call.mock.calls.filter(call => call[2])).toEqual([
    ['alpha', 'tasks.snapshot', ['remote']], ['beta', 'tasks.snapshot', ['remote']],
    ['beta', 'projects.sparky.decisions', ['remote']],
  ])
  expect(api.tasks.snapshot).toHaveBeenCalledOnce()
  expect(api.tasks.list).not.toHaveBeenCalled()
  expect(computer('here').work).toBe(input.work)
  expect(computer('alpha').work).toEqual([run])
  expect(current.errors).toEqual([])
})

it('keeps failures independent and recovers through manual and scheduled refresh', async () => {
  const remote = api.nodes.call.getMockImplementation()
  api.nodes.call.mockImplementation((id, method, projectId) =>
    method === 'projects.sparky.decisions' ? fail() : remote(id, method, projectId))
  api.tasks.snapshot.mockRejectedValueOnce(new Error('board failed'))
  await render({ projects: [project('local', local), project('remote', alpha)], nodes: [node('alpha')] })
  expect(snapshotProject('local').board).toBeUndefined()
  expect(snapshotProject('local').decisions).toEqual(decisions('local decision').items)
  expect(snapshotProject('remote').board.tasks).toEqual([card('alpha card')])
  expect(snapshotProject('remote').decisions).toBeUndefined()
  expect(current.errors.map(({ resource, projectId }) => [resource, projectId])).toEqual([
    ['board', 'local'], ['decisions', 'remote'],
  ])

  api.nodes.call.mockImplementation(remote)
  await refresh()
  expect(current.errors).toEqual([])
  expect(snapshotProject('local').board.tasks).toEqual([card('local card')])
  expect(snapshotProject('remote').decisions).toEqual(decisions('alpha decision').items)
  api.nodes.call.mockImplementation((id, method, projectId) =>
    method === 'tasks.work' ? fail() : remote(id, method, projectId))
  await tick(5_000)
  expect(current.errors).toEqual([])
  await tick(5_000)
  expect(computer('alpha').work).toEqual([run])
  expect(current.errors).toMatchObject([{ resource: 'work', computerId: 'alpha' }])
  await tick(10_000)
  expect(computer('alpha').work).toBeUndefined()
  expect(computer('alpha').agents).toEqual(roster.bots)
  api.nodes.call.mockImplementation(remote)
  await tick(10_000)
  expect(api.tasks.snapshot).toHaveBeenCalledTimes(2)
  expect(computer('alpha').work).toEqual([run])
  expect(current.errors).toEqual([])
})

it('does not commit the visible idle view between scheduled reads', async () => {
  const commits = vi.fn()
  await render({ work: [] }, commits)
  commits.mockClear()
  for (let second = 0; second < 9; second++) await tick(1_000)
  expect(api.nodes.call).not.toHaveBeenCalled()
  expect(commits).not.toHaveBeenCalled()
})

it('expires each remote work snapshot exactly twenty seconds after its response', async () => {
  const first = deferred()
  const second = deferred()
  const refreshPending = deferred()
  api.nodes.call.mockImplementation(id => (id === 'alpha' ? first : second).promise)
  await render({ nodes: [node('alpha'), node('beta')] })

  await tick(2_500)
  await act(async () => first.resolve([run]))
  await tick(300)
  const other = { ...run, taskId: 'other' }
  await act(async () => second.resolve([other]))
  api.nodes.call.mockReturnValue(refreshPending.promise)

  await tick(19_699)
  expect(computer('alpha').work).toEqual([run])
  expect(computer('beta').work).toEqual([other])
  await tick(1)
  expect(computer('alpha').work).toBeUndefined()
  expect(computer('beta').work).toEqual([other])
  await tick(299)
  expect(computer('beta').work).toEqual([other])
  await tick(1)
  expect(computer('beta').work).toBeUndefined()
})

it('shows no expired work after reopening or reconnecting before the new reply', async () => {
  let onWindowVisible
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => true,
    onWindowVisible(listener) {
      onWindowVisible = listener
      return () => {}
    },
  })
  const setVisible = value => act(async () => onWindowVisible(value))
  const oldConnection = deferred()
  const newConnection = deferred()
  await render({ nodes: [node('alpha')] })
  expect(computer('alpha').work).toEqual([run])
  await setVisible(false)
  await tick(21_000)
  expect(api.nodes.call).toHaveBeenCalledOnce()
  api.nodes.call.mockReturnValueOnce(oldConnection.promise).mockReturnValueOnce(newConnection.promise)

  await setVisible(true)
  expect(computer('alpha').work).toBeUndefined()
  expect(api.nodes.call).toHaveBeenCalledTimes(2)
  await render({ nodes: [node('alpha', 'offline')] })
  await render({ nodes: [{ ...node('alpha'), linkedAt: 2 }] })
  expect(computer('alpha').work).toBeUndefined()
  await act(async () => oldConnection.resolve([run]))
  expect(computer('alpha').work).toBeUndefined()
  expect(api.nodes.call).toHaveBeenCalledTimes(3)
  const resumed = { ...run, taskId: 'new after reconnect' }
  await act(async () => newConnection.resolve([resumed]))
  expect(computer('alpha').work).toEqual([resumed])
})

it('stops periodic reads while hidden, applies live events and catches up when visible', async () => {
  let visibility = 'visible'
  const state = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  const setVisibility = mode => act(async () => {
    visibility = mode
    document.dispatchEvent(new Event('visibilitychange'))
  })
  try {
    await render({ projects: [project('local', local), project('remote', alpha)], nodes: [node('alpha')] })
    await setVisibility('hidden')
    api.nodes.call.mockClear()
    api.projects.sparky.decisions.mockClear()
    const paused = current.snapshot
    await tick(45_000)
    expect(api.nodes.call).not.toHaveBeenCalled()
    expect(api.projects.sparky.decisions).not.toHaveBeenCalled()
    expect(current.snapshot).toBe(paused)
    await send({ type: 'tasks/delta', projectId: 'local', version: 1, epoch: 'epoch', revision: 2, added: [card('live while hidden')], removed: ['local card'], changed: [] })
    expect(snapshotProject('local').board.tasks).toEqual([card('live while hidden')])

    const remote = api.nodes.call.getMockImplementation()
    const resumed = { ...run, taskId: 'new after reopen' }
    api.nodes.call.mockImplementation((id, method, args) => method === 'tasks.work' ? [resumed] : remote(id, method, args))
    await setVisibility('visible')
    expect(api.nodes.call.mock.calls.some(([, method]) => method === 'tasks.work')).toBe(true)
    expect(api.projects.sparky.decisions).toHaveBeenCalledExactlyOnceWith('local')
    expect(computer('alpha').work).toEqual([resumed])
  } finally { state.mockRestore() }
})

it('replays a racing board event and applies changes without reading again', async () => {
  const pending = deferred()
  api.tasks.snapshot.mockReturnValueOnce(pending.promise)
  await render({ projects: [project('local', local)] })
  await send(board('local', 'newer event', 3))
  await send({ type: 'tasks/delta', projectId: 'local', version: 1, epoch: 'epoch', revision: 4,
    added: [card('delta card')], removed: ['newer event'], changed: [] })
  await act(async () => { pending.resolve(board('local', 'old snapshot', 2)) })
  expect(snapshotProject('local').board.tasks).toEqual([card('delta card')])
  expect(api.tasks.snapshot).toHaveBeenCalledTimes(1)
  await send({ type: 'tasks/delta', projectId: 'local', version: 1, epoch: 'epoch', revision: 5,
    added: [], removed: [], changed: [{ id: 'delta card', fields: { name: 'updated card' }, unset: [] }] })
  expect(snapshotProject('local').board.tasks[0].name).toBe('updated card')
  expect(api.tasks.snapshot).toHaveBeenCalledOnce()
  expect(api.tasks.list).not.toHaveBeenCalled()
})

it('retains offline rosters and stale cards, rejects late work and decisions, and clears sharing data', async () => {
  const remote = api.nodes.call.getMockImplementation()
  await render({ projects: [project('remote', alpha)], nodes: [node('alpha')] })
  const lateWork = deferred()
  const lateDecisions = deferred()
  api.nodes.call.mockImplementation((id, method, projectId) => {
    if (method === 'tasks.work') return lateWork.promise
    if (method === 'projects.sparky.decisions') return lateDecisions.promise
    return remote(id, method, projectId)
  })
  await refresh()
  await render({ nodes: [node('alpha', 'offline')] })
  await act(async () => {
    lateWork.resolve([run])
    lateDecisions.resolve(decisions('late decision'))
  })
  expect(computer('alpha')).toMatchObject({ offline: true, agents: roster.bots, work: undefined })
  expect(snapshotProject('remote').board).toMatchObject({ stale: true, tasks: [card('alpha card')] })
  expect(snapshotProject('remote').decisions).toBeUndefined()
  await send({ type: 'node/reset', nodeId: 'alpha', sharingChanged: true })
  expect(snapshotProject('remote').board).toBeUndefined()
  expect(computer('alpha').agents).toBeUndefined()
  await render({ teams: { alpha: { bots: [{ id: 'new', name: 'New team' }] } } })
  expect(computer('alpha').agents).toEqual([{ id: 'new', name: 'New team' }])
})

it('bounds the queue, rejects results from an old source or visit, and stops all timers on exit', async () => {
  const pending = deferred()
  const pendingDecision = deferred()
  api.tasks.snapshot.mockReturnValue(pending.promise)
  api.projects.sparky.decisions.mockReturnValue(pendingDecision.promise)
  const projects = Array.from({ length: 12 }, (_, i) => project(String(i), local))
  await render({ projects })
  expect(api.tasks.snapshot.mock.calls.length + api.projects.sparky.decisions.mock.calls.length).toBe(4)
  const firstId = api.tasks.snapshot.mock.calls[0][0]
  await render({ projects: [project(firstId, alpha)], nodes: [node('alpha')] })
  await refresh()
  await refresh()
  expect(api.tasks.snapshot.mock.calls.filter(([id]) => id === firstId)).toHaveLength(1)
  await act(async () => {
    pending.resolve(board(firstId, 'old source', 100))
    pendingDecision.resolve(decisions('old source'))
  })
  expect(snapshotProject(firstId)).toMatchObject({
    sourceComputerId: 'alpha', board: { tasks: [card('alpha card')] }, decisions: decisions('alpha decision').items,
  })
  const late = deferred()
  api.nodes.call.mockReturnValue(late.promise)
  await refresh()
  await render({ enabled: false })
  expect(listeners.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  const calls = api.nodes.call.mock.calls.length
  await tick(60_000)
  await act(async () => { late.resolve([]) })
  expect(api.nodes.call).toHaveBeenCalledTimes(calls)
  expect(current.snapshot).toMatchObject({ projects: [], computers: [] })
})

it('clears an online peer on sharing reset and only accepts post-reset reads', async () => {
  await render({ projects: [project('remote', alpha)], nodes: [node('alpha')] })
  const previous = {
    'projects.sparky.decisions': deferred(), 'tasks.work': deferred(),
  }
  const next = {
    'tasks.snapshot': deferred(), 'projects.sparky.decisions': deferred(), 'tasks.work': deferred(),
  }
  api.nodes.call.mockImplementation((id, method) => previous[method].promise)
  await refresh()
  api.nodes.call.mockImplementation((id, method) => next[method].promise)
  await send({ type: 'node/reset', nodeId: 'alpha', sharingChanged: true })
  expect(snapshotProject('remote')).toMatchObject({ board: undefined, decisions: undefined })
  expect(computer('alpha')).toMatchObject({ agents: undefined, work: undefined })
  await act(async () => {
    previous['projects.sparky.decisions'].resolve(decisions('old decision'))
    previous['tasks.work'].resolve([run])
  })
  expect(snapshotProject('remote')).toMatchObject({ board: undefined, decisions: undefined })
  expect(computer('alpha')).toMatchObject({ agents: undefined, work: undefined })
  await act(async () => {
    next['tasks.snapshot'].resolve(board('remote', 'shared card'))
    next['projects.sparky.decisions'].resolve(decisions('new decision'))
    next['tasks.work'].resolve([])
  })
  expect(snapshotProject('remote')).toMatchObject({
    board: { tasks: [card('shared card')] }, decisions: decisions('new decision').items,
  })
  expect(computer('alpha').work).toEqual([])
})
