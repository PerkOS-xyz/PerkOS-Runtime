// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useNodes } from '../src/renderer/src/nodes/useNodes'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { RailProjects } from '../src/renderer/src/work/RailProjects'
import { useProjectsAcrossNodes } from '../src/renderer/src/work/useProjectsAcrossNodes'

let root
let listeners
const initial = { id: 'mini', name: 'Mac mini', url: 'http://mini:3170', state: 'online', linkedAt: 1, queued: [], version: '0.1.98', versionCommit: '4f60a52', updatingTo: '66d3146', updateError: 'old failure' }
function Chip({ onRender }) {
  onRender?.()
  const { nodes, teams } = useNodes()
  const { projects } = useProjectsAcrossNodes(nodes)
  return <>
    <RailProjects projects={projects} nodes={nodes} openProjectId="project" onAllProjects={() => {}} onBoard={() => {}} onOpenLocal={() => {}} onOpenRemote={() => {}} onAdopt={async () => {}} />
    <NodesView nodes={nodes} teams={teams} onChat={() => {}} />
  </>
}
afterEach(() => {
  act(() => root?.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const settleOverview = () => act(async () => { await vi.advanceTimersByTimeAsync(450) })

async function mount(onRender) {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem('perkos.nodes.mode', 'list')
  listeners = new Set()
  window.perkos = {
    nodes: {
      self: vi.fn().mockResolvedValue({ id: 'studio', name: 'Mac Studio', version: '0.1.100', latestBuild: 102 }),
      list: vi.fn().mockResolvedValue([initial]),
      call: vi.fn(async (_id, method) => method === 'projects.overview' ? [{ projectId: 'project', orgId: 'org', name: 'Runtime', folder: '/tmp/runtime', working: 0, waiting: 0, threads: [], updatedAt: 0 }] : []),
    },
    projects: { overview: vi.fn().mockResolvedValue([]) },
    folders: { info: vi.fn().mockResolvedValue({ picker: false, home: '/tmp', example: '/tmp' }) },
    onEvent: callback => { listeners.add(callback); return () => listeners.delete(callback) },
  }
  const container = document.createElement('div')
  root = createRoot(container)
  await act(async () => root.render(<Chip onRender={onRender} />))
  await settleOverview()
  return container
}
function listener(event) { for (const callback of listeners) callback(event) }
function expectVersion(container, version) {
  expect(container.querySelector('.rail-chip[data-local="false"]').textContent).toBe(`Mac mini · v${version}`)
  expect(container.querySelector('.rail-folder-where').textContent).toBe(`Mac mini · v${version}`)
  expect(container.querySelector('[aria-label="Mac mini"] h2').textContent).toBe(`Mac mini · v${version}`)
}
it('updates the chip immediately when a linked computer reports a new version', async () => {
  const container = await mount()
  expect(container.textContent).toContain('Mac mini · v0.1.98')
  const remote = container.querySelector('[aria-label="Mac mini"]')
  expect(remote.textContent).toContain('4 builds behind')
  expect(remote.querySelector('h2').title).toBe('4f60a52')
  expect(container.querySelector('[aria-label="This computer"]').textContent).toContain('2 builds behind')
  act(() => listener({ type: 'node/event', nodeId: 'mini', event: { type: 'computer', computer: { version: '0.2.102' } } }))
  expect(remote.textContent).toContain('Up to date')
  expect(remote.querySelector('h2').title).toBe('')
  expectVersion(container, '0.2.102')
  expect(container.querySelector('[aria-label="Mac mini"]').textContent).not.toContain('old failure')
  expect(window.perkos.nodes.list).toHaveBeenCalledTimes(1)
})
it('reads a linked computer\'s projects again when it comes online', async () => {
  await mount()
  const asked = () => window.perkos.nodes.call.mock.calls.filter(([, method]) => method === 'projects.overview').length
  const before = asked()
  expect(before).toBeGreaterThan(0)
  act(() => listener({ type: 'node/event', nodeId: 'mini', event: { type: 'activity/link', online: false } }))
  await settleOverview()
  expect(asked()).toBe(before)
  // It was off when the window read it, or its projects were made since: they are read once it is back.
  act(() => listener({ type: 'node/event', nodeId: 'mini', event: { type: 'activity/link', online: true } }))
  await settleOverview()
  expect(asked()).toBe(before)
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(asked()).toBe(before + 1)
  // A computer that links into this one, and is not linked from here, cannot be asked: it is not.
  act(() => listener({ type: 'node/event', nodeId: 'laptop', event: { type: 'activity/link', online: true } }))
  await settleOverview()
  expect(window.perkos.nodes.call.mock.calls.some(([id]) => id === 'laptop')).toBe(false)
  expect(asked()).toBe(before + 1)
})
it('reloads the linked version when its event stream resets after restart', async () => {
  const container = await mount()
  window.perkos.nodes.list.mockResolvedValue([{ ...initial, version: '0.2.102', updatingTo: undefined, updateError: undefined }])
  await act(async () => listener({ type: 'node/reset', nodeId: 'mini' }))
  expectVersion(container, '0.2.102')
})

it('reads only when local and linked assignments change and skips equal overview updates', async () => {
  const renders = vi.fn()
  await mount(renders)
  const local = window.perkos.projects.overview
  const remote = window.perkos.nodes.call
  const peerOverviewReads = () => remote.mock.calls.filter(([, method]) => method === 'projects.overview')
  const run = { projectId: 'project', taskId: 'task', agentId: 'agent', state: 'working', text: '' }
  const sendWork = async (work, assignmentsChanged, legacy = false) => {
    await act(async () => {
      if (!legacy) listener({ type: 'work', work, assignmentsChanged })
      listener({ type: 'node/event', nodeId: 'mini', event: legacy
        ? { type: 'work', work }
        : { type: 'work', work, assignmentsChanged } })
      await vi.advanceTimersByTimeAsync(10_000)
    })
  }

  local.mockClear()
  remote.mockClear()
  renders.mockClear()
  await sendWork([run], false)
  expect(local).not.toHaveBeenCalled()
  expect(peerOverviewReads()).toHaveLength(0)

  await act(async () => {
    listener({ type: 'work', work: [run], assignmentsChanged: true })
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(local).toHaveBeenCalledTimes(1)
  expect(peerOverviewReads()).toEqual([['mini', 'projects.overview']])
  expect(renders).not.toHaveBeenCalled()

  await sendWork([{ ...run, text: 'Working on it' }], false, true)
  expect(local).toHaveBeenCalledTimes(1)
  expect(peerOverviewReads()).toHaveLength(1)
  expect(renders).not.toHaveBeenCalled()

  await sendWork([{ ...run, taskId: 'next' }], undefined, true)
  expect(local).toHaveBeenCalledTimes(2)
  expect(peerOverviewReads()).toHaveLength(2)
  expect(renders).not.toHaveBeenCalled()

  await sendWork([], undefined, true)
  expect(local).toHaveBeenCalledTimes(3)
  expect(peerOverviewReads()).toHaveLength(3)
  expect(renders).not.toHaveBeenCalled()
})

it('ignores an overview reply when a newer read has already completed', async () => {
  const container = await mount()
  const call = window.perkos.nodes.call
  let finishOlder
  call.mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
  const overview = name => [{ projectId: 'project', orgId: 'org', name, folder: '/tmp/runtime', working: 0, waiting: 0, threads: [], updatedAt: 0 }]
  call.mockResolvedValueOnce(overview('Latest overview'))
  const refresh = () => act(async () => {
    listener({ type: 'node/event', nodeId: 'mini', event: { type: 'work', work: [], assignmentsChanged: true } })
    await vi.advanceTimersByTimeAsync(10_000)
  })
  await refresh()
  await refresh()
  expect(container.textContent).toContain('Latest overview')
  await act(async () => finishOlder(overview('Older overview')))
  expect(container.textContent).toContain('Latest overview')
  expect(container.textContent).not.toContain('Older overview')
})
