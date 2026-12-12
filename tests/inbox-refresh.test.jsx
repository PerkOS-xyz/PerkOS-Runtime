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
      list: vi.fn(async () => nodes),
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

function nativeWindow(initialVisibility) {
  let notify
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => initialVisibility,
    onWindowVisible: listener => {
      notify = listener
      return () => { notify = undefined }
    },
  })
  return visible => act(async () => notify?.(visible))
}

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

it('defers fan-out and board projection when the native window is hidden, but still clears revoked rows', async () => {
  const show = nativeWindow(false)
  const projectId = 'p'
  const task = { id: 'draft', projectId, name: 'Draft', status: 'Review', updatedAt: 10, statusAt: 5, result: 'Ready' }
  api.projects.list = async () => [{ id: projectId, orgId: 'org', name: 'Project' }]
  api.tasks = { snapshot: vi.fn(async () => ({ type: 'tasks', projectId, revision: 1, tasks: [task] })) }
  api.coordination = { get: async () => ({ messages: [] }) }
  api.plans = { get: async () => undefined }
  expect(document.visibilityState).toBe('visible')
  await mount()
  await act(async () => {
    emit({ type: 'turn/done' })
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(api.nodes.list).not.toHaveBeenCalled()
  expect(api.nodes.call).not.toHaveBeenCalled()
  expect(api.tasks.snapshot).not.toHaveBeenCalled()

  await show(true)
  await advance()
  expect(api.nodes.list).toHaveBeenCalledOnce()
  expect(snapshot.rows.find(row => row.kind === 'task')?.task.status).toBe('Review')
  expect(snapshot.rows.some(row => row.sourceNode === 'peer')).toBe(true)
  const peerReads = api.nodes.call.mock.calls.length

  await show(false)
  await act(async () => {
    emit({ type: 'tasks/delta', version: 1, projectId, revision: 2, added: [], removed: [],
      changed: [{ id: task.id, fields: { status: 'Done', updatedAt: 11 }, unset: [] }],
    })
    emit({ type: 'node/event', nodeId: 'peer', event: { type: 'turn/message' } })
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(api.nodes.list).toHaveBeenCalledOnce()
  expect(snapshot.rows.find(row => row.kind === 'task')?.task.status).toBe('Review')

  nodes = []
  await act(async () => emit({ type: 'node/reset', nodeId: 'peer', sharingChanged: true }))
  expect(snapshot.rows).toEqual([])
  expect(snapshot.homeReview).toEqual([])
  await act(async () => {
    emit({ type: 'turn/done' })
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(api.nodes.list).toHaveBeenCalledOnce()
  expect(api.nodes.call).toHaveBeenCalledTimes(peerReads)
  expect(snapshot.rows).toEqual([])

  api.inbox.proposals.mockResolvedValueOnce([{ ...proposal, label: 'Fresh local proposal' }])
  await show(true)
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(api.nodes.list).toHaveBeenCalledTimes(2)
  expect(api.tasks.snapshot).toHaveBeenCalledOnce()
  expect(snapshot.rows).toMatchObject([{ kind: 'proposal', label: 'Fresh local proposal', sourceNode: 'here' }])
  expect(snapshot.loading).toBe(false)
})

it('waits for the current reconciliation on a quick hide and restore and drops its result', async () => {
  const show = nativeWindow(true)
  const previous = Promise.withResolvers()
  const current = Promise.withResolvers()
  await mount()
  await advance()
  expect(snapshot.rows).toMatchObject([{ label: proposal.label }])
  api.inbox.proposals.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)

  await act(async () => emit({ type: 'turn/done' }))
  await act(async () => vi.advanceTimersByTimeAsync(10_100))
  expect(api.inbox.proposals).toHaveBeenCalledTimes(2)
  await show(false)
  await show(true)
  await act(async () => vi.advanceTimersByTimeAsync(1_000))
  expect(api.nodes.list).toHaveBeenCalledTimes(2)

  await act(async () => previous.resolve([{ ...proposal, label: 'Previous reconciliation' }]))
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(3)
  expect(snapshot.rows).toMatchObject([{ label: proposal.label }])

  await act(async () => current.resolve([{ ...proposal, label: 'Current reconciliation' }]))
  expect(snapshot.rows.map(row => row.label)).toContain('Current reconciliation')
  expect(snapshot.rows.map(row => row.label)).not.toContain('Previous reconciliation')
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(api.nodes.list).toHaveBeenCalledTimes(3)
})

it('settles explicit refreshes when the window is hidden and resumes the read on restore', async () => {
  const show = nativeWindow(true)
  const pending = Promise.withResolvers()
  const settled = vi.fn()
  await mount()
  api.inbox.proposals.mockReturnValueOnce(pending.promise)
  await act(async () => { void snapshot.refresh().then(settled) })
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(2)
  expect(settled).not.toHaveBeenCalled()

  await show(false)
  expect(settled).toHaveBeenCalledOnce()
  await act(async () => { void snapshot.refresh().then(settled) })
  expect(settled).toHaveBeenCalledTimes(2)
  await act(async () => pending.resolve([]))
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(2)

  await show(true)
  await advance()
  expect(api.inbox.proposals).toHaveBeenCalledTimes(3)
})
