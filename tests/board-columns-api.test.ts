import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { linkCall, linkEvent } from '../src/main/link-permission'
import { buildApi } from '../src/shared/client'
import { LINK_ACTIONS, type LinkPermission } from '../src/shared/contract'
import { AT_THE_WINDOW } from '../src/shared/initiator'

const transport = { pickFolder: async () => undefined, openExternal: async () => undefined }

it('shows paused reviewers on linked Home only when visible project history supports the pause', () => {
  const sharedReviewer = { agentId: 'shared-reviewer', agentName: 'Shared reviewer', nodeId: 'mini', nodeName: 'Mac mini' }
  const localReviewer = { ...sharedReviewer, agentId: 'local-reviewer', agentName: 'Local reviewer' }
  const activeReviewer = { ...sharedReviewer, agentId: 'active-reviewer', agentName: 'Active reviewer' }
  const pausedReviewers = vi.fn((ids: string[]) => ids.flatMap(id =>
    id === 'shared' ? [sharedReviewer, activeReviewer] : [localReviewer]))
  const projects = { isLocalOnly: (id: string) => id === 'local', board: () => [], pausedReviewers }
  const ctx = { projects, get: (service: string) => service === 'projects' ? projects : undefined } as unknown as Context
  const grant: LinkPermission = { projects: 'all', agents: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0 }
  const home = linkCall(ctx, grant, 'home.summary', [])
  expect(home.allowed).toBe(true)
  expect(home.filter?.({
    projects: [{ projectId: 'shared' }, { projectId: 'local' }],
    agents: [],
    review: [],
    pausedReviewers: [sharedReviewer, localReviewer],
    graph: { nodes: [], links: [] },
  })).toMatchObject({
    projects: [{ projectId: 'shared' }],
    pausedReviewers: [sharedReviewer],
  })
  expect(pausedReviewers).toHaveBeenCalledExactlyOnceWith(['shared'])
})

it('passes split confirmation through the local desktop client only', async () => {
  const result = { id: 'task' }
  const confirmTaskSplit = vi.fn(() => result)
  const ctx = { projects: { confirmTaskSplit } } as unknown as Context
  const hosts: ApiHost[] = [
    { ...transport, local: false, scope: 'act' },
    { ...transport, local: false, scope: 'coordinate' },
    { ...transport, local: false, scope: 'view' },
    { ...transport, local: false, peer: 'linked', asking: AT_THE_WINDOW },
    { ...transport, local: false, peer: 'linked', asking: { for: { kind: 'agent', agentId: 'builder' } } },
  ]
  const connect = (host: ApiHost) => {
    const { handlers } = createApi(ctx, host)
    return buildApi(async <T>(method: string, ...args: unknown[]) => handlers[method]!(...args) as T, () => () => {})
  }
  for (const host of hosts) {
    await expect(connect(host).tasks.confirmSplit('task', 'attempt', 'revision')).rejects.toThrow()
  }
  const grant: LinkPermission = { projects: 'all', agents: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0 }
  expect(linkCall(ctx, grant, 'tasks.confirmSplit', ['task', 'attempt', 'revision']).allowed).toBe(false)
  expect(confirmTaskSplit).not.toHaveBeenCalled()
  await expect(connect({ ...transport, local: true }).tasks.confirmSplit('task', 'attempt', 'revision')).resolves.toBe(result)
  expect(confirmTaskSplit).toHaveBeenCalledExactlyOnceWith('task', 'attempt', 'revision', { kind: 'person' })
})

it('keeps custom projects off full-grant links and rejects shared activation', async () => {
  const local = { id: 'custom' }
  const legacy = { id: 'legacy' }
  const projects = {
    isLocalOnly: (id: string) => id === local.id,
    list: () => [local, legacy],
    board: () => [],
    project: (id: string) => [local, legacy].find(project => project.id === id),
    task: (id: string) => id === 'custom-task' ? { projectId: local.id } : undefined,
  }
  const oplog = { vector: vi.fn(() => ({})), since: vi.fn(), apply: vi.fn() }
  const ctx = { projects, oplog, get: (service: string) => service === 'projects' ? projects : undefined } as unknown as Context
  const grant: LinkPermission = { projects: 'all', agents: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0 }
  const link = (method: string, ...args: unknown[]) => linkCall(ctx, grant, method, args)
  const list = link('projects.list')
  expect(list.allowed).toBe(true)
  expect(list.filter?.(projects.list())).toEqual([legacy])
  expect(link('tasks.snapshot', local.id).allowed).toBe(false)
  expect(link('tasks.create', { projectId: local.id }).allowed).toBe(false)
  expect(link('tasks.start', 'custom-task').allowed).toBe(false)
  expect(link('projects.adopt', local).allowed).toBe(false)
  expect(link('tasks.snapshot', legacy.id).allowed).toBe(true)
  expect(linkEvent(ctx, grant, { type: 'turn/text', botId: 'agent', chatId: 'sparky-custom', turnId: 'turn', delta: 'private' })).toBeUndefined()
  expect(linkEvent(ctx, grant, { type: 'oplog', scope: 'project:custom' })).toBeUndefined()
  expect(link('chats.history', 'project-custom-builder').allowed).toBe(false)
  const summary = link('home.summary').filter?.({
    projects: [{ projectId: local.id }, { projectId: legacy.id }],
    agents: [{ botId: 'builder', working: 1, current: 'Local task' }],
    review: [{ projectId: local.id }],
    graph: {
      nodes: [{ id: 'project:custom' }, { id: 'project:legacy' }, { id: 'task:custom-task' }],
      links: [{ source: 'task:custom-task', target: 'project:custom', kind: 'on' }],
    },
  })
  expect(summary).toEqual({
    projects: [{ projectId: legacy.id }],
    agents: [{ botId: 'builder', backlog: 0, working: 0, review: 0, done: 0 }],
    review: [], graph: { nodes: [{ id: 'project:legacy' }], links: [] },
  })

  const peer = createApi(ctx, { ...transport, local: false, peer: 'linked', asking: AT_THE_WINDOW })
  const desktop = createApi(ctx, { ...transport, local: true })
  try {
    expect(() => desktop.handlers['nodes.call']!('linked', 'projects.adopt', [local])).toThrow(/stay on this computer/)
    for (const method of ['oplog.vector', 'oplog.since', 'oplog.apply']) {
      expect(link(method, 'project:custom').allowed).toBe(false)
      expect(() => peer.handlers[method]!('project:custom')).toThrow(/does not share/)
    }
    expect(peer.handlers['oplog.vector']!('project:legacy')).toEqual({})
    expect(() => peer.handlers['oplog.apply']!('project:legacy', [
      { entity: 'project', field: 'boardColumnsEnabled', value: true },
    ])).toThrow(/cannot be activated/)
    expect(oplog.apply).not.toHaveBeenCalled()
  } finally {
    peer.dispose()
    desktop.dispose()
  }
})
