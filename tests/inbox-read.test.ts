import { BoardStore } from '../src/renderer/src/work/activity-store'
import { expect, it, vi } from 'vitest'
import type { CoordinationMessage, InboxProposal, Project, ProjectPlan, Task } from '../src/shared/contract'
import { readInbox, type InboxReadApi } from '../src/renderer/src/inbox/readInbox'

const project = (id: string, orgId = 'agency') => ({ id, name: id, orgId, updatedAt: 1 }) as Project
const task = (projectId: string, id: string, extra: Partial<Task> = {}) => ({
  projectId, id, name: id, status: 'Review', updatedAt: 10, statusAt: 5, result: 'Ready', ...extra,
}) as Task
const question = (extra: Partial<CoordinationMessage> = {}): CoordinationMessage => ({
  id: 'question', from: 'peer', fromName: 'Studio', kind: 'question', to: 'person', text: 'Ship?', ts: 12, ...extra,
})
const peer = { id: 'peer', name: 'Studio', state: 'online' }
const proposal: InboxProposal = {
  chatId: 'sparky', botId: 'sparky', proposalId: 'one', at: 20, label: 'Sparky proposal pending',
  card: { kind: 'proposal', intro: 'Preview', available: true, rows: [] },
}
const fixture = () => {
  const call = vi.fn(async (_node: string, method: string, _args: unknown[]): Promise<unknown> => {
    if (method === 'coordination.get') return { messages: [] }
    if (method === 'plans.get') return undefined
    return []
  })
  const local = {
    nodes: { self: async () => ({ id: 'here', name: 'Laptop' }), list: async () => [peer], call },
    projects: { list: vi.fn(async (): Promise<Project[]> => []) },
    tasks: { snapshot: vi.fn(async (_id: string): Promise<Task[]> => []) },
    coordination: { get: vi.fn(async () => ({ messages: [] as CoordinationMessage[] })) },
    plans: { get: vi.fn(async (): Promise<ProjectPlan | undefined> => undefined) },
    chats: { live: async () => [] },
    inbox: { proposals: async () => [proposal] },
  }
  const api = local as unknown as InboxReadApi
  const boards = new BoardStore(async (id, nodeId) => ({
    type: 'tasks', projectId: id,
    tasks: nodeId === undefined ? await local.tasks.snapshot(id) : await api.nodes.call<Task[]>(nodeId, 'tasks.snapshot', [id]),
  }))
  return { read: async () => (await readInbox(api, boards))(), local, call }
}

it('reads remote-only projects and preserves conversation identity and scoped proposal previews', async () => {
  const { read, local, call } = fixture()
  local.projects.list.mockResolvedValue([project('local')])
  local.tasks.snapshot.mockResolvedValue([task('local', 'same')])
  call.mockImplementation(async (_node, method, args) => {
    switch (method) {
      case 'projects.list': return [project('remote', 'cafe')]
      case 'tasks.snapshot': return [task(String(args[0]), 'same')]
      case 'coordination.get': return { messages: [question()] }
      case 'inbox.proposals': return [proposal]
      case 'chats.live': return [{ chatId: 'project-remote', botId: 'bot', turnId: 'turn', approvals: [{ id: 'approval', state: 'asking', askedAt: 30 }] }]
      default: return undefined
    }
  })
  const snapshot = await read()
  expect(snapshot.rows.map(row => [row.kind, row.sourceNode, row.project?.orgId])).toEqual([
    ['approval', 'peer', 'cafe'], ['proposal', 'here', undefined], ['proposal', 'peer', undefined],
    ['question', 'peer', 'cafe'], ['task', 'here', 'agency'], ['task', 'peer', 'cafe'],
  ])
  expect(snapshot.rows[1]).toMatchObject({ proposal: proposal.card })
  expect(snapshot.rows[2]).toMatchObject({ label: proposal.label, proposal: undefined })
  expect(new Set(snapshot.rows.map(row => row.id)).size).toBe(6)
  expect(call).toHaveBeenCalledWith('peer', 'tasks.snapshot', ['remote'])
  await read()
  expect(call.mock.calls.filter(([, method]) => method.startsWith('tasks.'))).toEqual([['peer', 'tasks.snapshot', ['remote']]])
  expect(local.tasks.snapshot).toHaveBeenCalledOnce()
})

it('reconciles replicas before projecting, including decisions settled on a different computer', async () => {
  const { read, local, call } = fixture()
  local.projects.list.mockResolvedValue([project('shared')])
  local.tasks.snapshot.mockResolvedValue([task('shared', 'review'), task('shared', 'settled')])
  local.coordination.get.mockResolvedValue({ messages: [question()] })
  call.mockImplementation(async (_node, method) => {
    switch (method) {
      case 'projects.list': return [project('shared')]
      case 'tasks.snapshot': return [
        task('shared', 'review', { ownerNode: 'peer', updatedAt: 11 }),
        task('shared', 'settled', { status: 'Done', updatedAt: 11 }),
      ]
      case 'coordination.get': return { messages: [question({ ok: true })] }
      case 'plans.get': return undefined
      default: return []
    }
  })
  expect((await read()).rows.filter(row => row.kind !== 'proposal')).toMatchObject([
    { kind: 'task', id: '["shared","task","review"]', sourceNode: 'peer', task: { updatedAt: 11 } },
  ])
})

it('keeps successful reads when a peer is older or only partially reachable', async () => {
  const { read, call } = fixture()
  call.mockImplementation(async (_node, method) => {
    switch (method) {
      case 'projects.list': return [project('remote')]
      case 'tasks.snapshot': return [task('remote', 'review')]
      case 'coordination.get': throw new Error('Call not allowed')
      case 'inbox.proposals': throw new Error('Unknown method')
      case 'plans.get': return undefined
      default: return []
    }
  })
  const snapshot = await read()
  expect(snapshot.rows.map(row => row.kind)).toEqual(['proposal', 'task'])
  expect(snapshot.unavailableComputers).toEqual(['Studio'])
})

it('uses the available plan replica after a read failure and clears it after a successful empty local read', async () => {
  const { read, local, call } = fixture()
  const draft: ProjectPlan = { id: 'draft', projectId: 'shared', state: 'plan_proposed', byName: 'Studio', createdAt: 50, tasks: [] }
  local.projects.list.mockResolvedValue([project('shared')])
  local.plans.get.mockRejectedValueOnce(new Error('Read failed'))
  call.mockImplementation(async (_node, method) => {
    if (method === 'projects.list') return [project('shared')]
    if (method === 'plans.get') return draft
    if (method === 'coordination.get') return { messages: [] }
    return []
  })
  expect((await read()).rows[0]).toMatchObject({ kind: 'plan', sourceNode: 'peer', plan: draft })
  expect((await read()).rows.some(row => row.kind === 'plan')).toBe(false)
})

it('bounds outstanding reads across linked projects', async () => {
  const { read, call } = fixture()
  const blocked: (() => void)[] = []
  call.mockImplementation(async (_node, method) => {
    if (method === 'projects.list') return Array.from({ length: 5 }, (_, index) => project(String(index)))
    if (method === 'chats.live' || method === 'inbox.proposals') return []
    await new Promise<void>(resolve => blocked.push(resolve))
    if (method === 'coordination.get') return { messages: [] }
    return method === 'tasks.snapshot' ? [] : undefined
  })
  const reading = read()
  await vi.waitFor(() => expect(blocked).toHaveLength(6))
  blocked.splice(0).forEach(resolve => resolve())
  await vi.waitFor(() => expect(blocked).toHaveLength(6))
  blocked.splice(0).forEach(resolve => resolve())
  await vi.waitFor(() => expect(blocked).toHaveLength(3))
  blocked.splice(0).forEach(resolve => resolve())
  expect((await reading).unavailableComputers).toEqual([])
})
