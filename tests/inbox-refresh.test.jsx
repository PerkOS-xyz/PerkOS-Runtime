// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useInbox } from '../src/renderer/src/inbox/useInbox'

const proposal = { chatId: 'chat', proposalId: 'proposal', at: 5, label: 'Sparky proposal pending' }

let root, host, snapshot, emit, nodes, api
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  host = document.createElement('div')
  root = createRoot(host)
  nodes = [{ id: 'peer', name: 'Studio', state: 'online' }]
  api = {
    onEvent: listener => { emit = listener; return () => { emit = undefined } },
    nodes: {
      self: async () => ({ id: 'here', name: 'Laptop' }),
      list: async () => nodes,
      call: vi.fn(async (_id, method) => method === 'inbox.proposals' ? [proposal] : []),
    },
    projects: { list: async () => [] },
    chats: { live: async () => [] },
    inbox: { proposals: vi.fn(async () => []) },
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const mount = () => {
  function Probe() {
    snapshot = useInbox(api)
    return null
  }
  return act(async () => root.render(<Probe />))
}
const advance = () => act(async () => vi.advanceTimersByTimeAsync(100))

it('drops the previous share and in-flight results when a peer revokes access', async () => {
  await mount()
  expect(snapshot.rows).toHaveLength(1)
  let release
  api.nodes.call.mockImplementation(async (_id, method) =>
    method === 'inbox.proposals' ? new Promise(resolve => { release = resolve }) : [])
  await act(async () => { emit({ type: 'node/event', nodeId: 'peer', event: { type: 'turn/message' } }) })
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(release).toBeTypeOf('function')
  nodes = []
  await act(async () => { emit({ type: 'node/reset', nodeId: 'peer', sharingChanged: true }) })
  expect(snapshot.rows).toEqual([])
  await act(async () => { release([proposal]) })
  await advance()
  expect(snapshot.rows).toEqual([])
  expect(snapshot.loading).toBe(false)
})

it('coalesces updates and clears a decision settled in another window', async () => {
  api.inbox.proposals.mockResolvedValueOnce([proposal])
  await mount()
  expect(snapshot.rows.some(row => row.sourceNode === 'here')).toBe(true)
  await act(async () => {
    emit({ type: 'turn/message' })
    emit({ type: 'turn/done' })
    window.dispatchEvent(new Event('focus'))
  })
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(2)
  expect(snapshot.rows.map(row => row.sourceNode)).toEqual(['peer'])
})

it('spaces automatic reconciliation at least ten seconds apart during a burst of linked and local events', async () => {
  await mount()
  for (let batch = 0; batch < 2; batch++) {
    for (let tick = 0; tick < 9; tick++) {
      await act(async () => {
        emit({ type: 'turn/done' })
        emit({ type: 'node/event', nodeId: 'peer', event: { type: 'plan' } })
        await vi.advanceTimersByTimeAsync(1_000)
      })
    }
    await act(async () => vi.advanceTimersByTimeAsync(999))
    expect(api.inbox.proposals).toHaveBeenCalledTimes(batch + 1)
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(api.inbox.proposals).toHaveBeenCalledTimes(batch + 2)
  }
})

it('publishes a slow initial read and leaves board notices on the store path', async () => {
  let release
  api.inbox.proposals.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await mount()
  expect(snapshot.loading).toBe(true)
  await act(async () => {
    emit({ type: 'tasks/delta' })
    emit({ type: 'oplog', scope: 'project:p' })
    release([])
  })
  expect(snapshot.loading).toBe(false)
  expect(snapshot.rows.map(row => row.sourceNode)).toEqual(['peer'])
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(1)
})

it('rechecks a pending proposal after its board changes without reloading the board', async () => {
  const projectId = 'p'
  api.projects.list = async () => [{ id: projectId, orgId: 'org', name: 'Project' }]
  api.tasks = {
    snapshot: vi.fn(async () => ({ type: 'tasks', projectId, revision: 1, tasks: [] })),
  }
  api.coordination = { get: async () => ({ messages: [] }) }
  api.plans = { get: async () => undefined }
  api.inbox.proposals.mockResolvedValueOnce([{ ...proposal, projectId }])
  await mount()
  expect(snapshot.rows.some(row => row.sourceNode === 'here')).toBe(true)
  await act(async () => emit({ type: 'tasks/delta', version: 1, projectId, revision: 2,
    added: [{ id: 'new', projectId, name: 'A task', status: 'Backlog', createdAt: 1, updatedAt: 1 }],
    removed: [], changed: [],
  }))
  await act(async () => vi.advanceTimersByTimeAsync(9_999))
  expect(api.inbox.proposals).toHaveBeenCalledOnce()
  await act(async () => vi.advanceTimersByTimeAsync(101))
  expect(snapshot.rows.some(row => row.sourceNode === 'here')).toBe(false)
  expect(api.tasks.snapshot).toHaveBeenCalledOnce()
})
