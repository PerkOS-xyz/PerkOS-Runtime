import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Coordinator } from '../src/coordinator/client'
import { callTool, tools } from '../src/coordinator/tools'
import { createApi } from '../src/main/api'
import type { CoordinationMessage, HomeWorkload, Task, WorkState } from '../src/shared/contract'
import { FILE_SCOPE_NOTICE, MERGE_TURN_WAITING } from '../src/shared/review-exits'

const local = { id: 'local', name: 'Laptop', version: '1.2.3' }
const remote = { id: 'remote', name: 'Studio', state: 'online', version: '1.2.2', lastSeenAt: 123 }
const agent = { id: 'builder', name: 'Builder', runtime: 'codex', model: 'model-a' }
const reviewer = { id: 'reviewer', name: 'Reviewer', runtime: 'claude', model: '' }
const checker = { id: 'checker', name: 'Checker', runtime: 'local', model: 'model-b' }
const idle = { ...agent, id: 'idle', name: 'Idle' }

it('reports idle builder slots and the groups of cards that are waiting', async () => {
  const client = new Coordinator()
  const tasks: (Pick<Task, 'id' | 'projectId' | 'status'> & Partial<Task>)[] = [
    { id: 'merge', projectId: 'project', code: 'TASK-309', status: 'Review', dispatchState: 'awaiting_merge' },
    { id: 'child', projectId: 'project', status: 'Backlog', parents: ['merge'] },
    { id: 'approval', projectId: 'project', status: 'Review' },
  ]
  const project = { id: 'project', name: 'Runtime changes', merger: { nodeId: remote.id }, router: { settings: { mergerBuilds: 'never' } } }
  let running = 3
  const messages: CoordinationMessage[] = []
  const work: WorkState[] = []
  const otherTasks: { id: string; status: string }[] = []
  vi.spyOn(client, 'call').mockImplementation(async (method, args) => ({
    'nodes.self': local, 'nodes.list': [{ ...remote, state: 'offline' }], 'nodes.builderStatus': { running, limit: 8, queued: 0 },
    'tasks.list': args?.[0] === 'other' ? otherTasks : tasks, 'tasks.work': work, 'coordination.get': { messages },
    'projects.list': [project, { id: 'other', name: 'Other' }],
  } as Record<string, unknown>)[method])
  const answer = await callTool(client, 'workload', { project: 'project' })
  expect(answer).toMatchObject({
    idleReason: 'Nothing is ready to build.',
    idleSummary: 'Nothing is ready to build. 1 waits for its merge, 1 waits for TASK-309, 1 waits for you.',
    computers: [{ id: local.id, idleReason: '5 builders free: no task is ready to build' }, { id: remote.id }],
    waitingGroups: [
      { kind: 'merge', count: 1, taskIds: ['merge'] },
      { kind: 'parent', count: 1, parents: ['TASK-309'], taskIds: ['child'] },
      { kind: 'person', count: 1, taskIds: ['approval'] },
    ],
  })
  const ctx = new Context()
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  try {
    for (const method of ['nodes.self', 'nodes.list', 'nodes.load', 'nodes.builderStatus', 'nodes.call', 'router.status', 'bots.list', 'tasks.work', 'tasks.list', 'projects.list', 'coordination.get']) {
      api.handlers[method] = (...args) => client.call(method, args)
    }
    const notice = api.handlers['home.workload']!
    expect(await notice('project')).toHaveProperty('idleNotice',
      'Nothing is ready to build. 1 task waits for another task. 1 project alert. Studio is reserved for merges and merge checks.')
    tasks[0]!.reviewNotice = MERGE_TURN_WAITING
    tasks.push(
      { id: 'blocker', projectId: 'project', code: 'TASK-797', status: 'Backlog' },
      { id: 'dependent', projectId: 'project', status: 'Backlog', parents: ['blocker'], dispatchState: 'held', error: FILE_SCOPE_NOTICE },
      { id: 'queued', projectId: 'project', status: 'Backlog', waitNotice: 'Waits: every builder slot is taken (2 of 2 working)' },
      { id: 'repair', projectId: 'project', status: 'Review', reviewNotice: 'Stopped after 3 reviewer rounds.' },
    )
    messages.push(...['blocker', 'merge', 'dependent', 'queued'].map((taskId): CoordinationMessage => ({
      id: 'ask-' + taskId, kind: 'question', from: local.id, fromName: 'Sparky', to: 'person',
      taskId, text: 'What should I do?', ts: 10,
    })))
    work.push({ taskId: 'repair', projectId: 'project', agentId: agent.id, state: 'working', text: '' })
    const reason = 'TASK-797 waits for you and holds up 1 task. Nothing is ready to build.'
    expect(await callTool(client, 'workload', { project: 'project' })).toHaveProperty('idleSummary',
      reason + ' 2 wait for you, 1 waits for its merge, 1 waits for TASK-309, 1 waits for TASK-797, 1 waits for a builder, 1 is in progress.')
    expect(await notice('project')).toMatchObject({
      idleReason: reason,
      idleNotice: reason + ' 2 tasks wait for another task. 2 project alerts. Studio is reserved for merges and merge checks.',
      waitingGroups: [
        { kind: 'person', count: 2, taskIds: ['approval', 'blocker'] },
        { kind: 'merge', count: 1, taskIds: ['merge'] },
        { kind: 'parent', count: 1, parents: ['TASK-309'], taskIds: ['child'] },
        { kind: 'parent', count: 1, parents: ['TASK-797'], taskIds: ['dependent'] },
        { kind: 'queued', count: 1, taskIds: ['queued'] },
        { kind: 'running', count: 1, taskIds: ['repair'] },
      ],
      computers: [{ id: local.id, idleReason: reason }, { id: remote.id }],
    })
    tasks.splice(-4)
    messages.length = 0
    work.length = 0
    otherTasks.push({ id: 'other-approval', status: 'Review' })
    expect(await notice()).toHaveProperty('idleNotice',
      'Nothing is ready to build. 1 task waits for another task. 2 project alerts. Studio is reserved for merges and merge checks for Runtime changes.')
    otherTasks.push({ id: 'ready', status: 'Backlog' })
    expect(await notice('project')).not.toHaveProperty('idleNotice')
    expect(await notice()).not.toHaveProperty('idleNotice')
    otherTasks.pop()
    running = 8
    expect(await notice('project')).not.toHaveProperty('idleNotice')
    expect(await notice()).not.toHaveProperty('idleNotice')
  } finally {
    api.dispose()
    await ctx.fiber.dispose()
  }
})

function fixture(remoteError?: string, offline = false) {
  const client = new Coordinator()
  const now = Date.now()
  const yesterday = new Date(now).setHours(0, 0, 0, -1)
  const board = [
    { id: 'build', code: 'TASK-1', name: 'Build it', status: 'In progress', ownerNode: local.id, agentId: agent.id, agentName: agent.name },
    { id: 'review', code: 'TASK-2', name: 'Review it', status: 'Review', ownerNode: remote.id, agentId: agent.id, reviews: [{ id: 'review-round' }] },
    { id: 'old', status: 'Done', ownerNode: remote.id, agentId: agent.id, statusAt: yesterday, updatedAt: now },
    { id: 'done', status: 'Done', ownerNode: remote.id, agentId: agent.id, statusAt: now },
    { id: 'unassigned', status: 'Backlog', createdOn: local.id },
  ]
  const extra = [{ id: 'check', code: 'TASK-5', name: 'Check it', status: 'In progress', ownerNode: local.id, agentId: checker.id }]
  const run = (agentId: string, taskId: string, projectId = 'project') => ({ agentId, taskId, projectId, state: 'working', text: 'private run output' })
  const stats = {
    'nodes.load': { latest: { cores: 8, loadAverage: [12.345, 4.55, 3.125], cpuBusy: 91.23, memoryFreePercent: 18.28, swapUsedPercent: 2.77 }, series: [{ private: 'older sample' }] },
    'nodes.builderStatus': { cores: 8, running: 1, limit: 3, setting: 'auto' },
    'router.status': { working: 2, limit: 4 },
  }
  const localReads: Record<string, unknown> = {
    ...stats,
    'nodes.self': local,
    'nodes.list': [{ ...local, state: 'online' }, offline ? { ...remote, state: 'offline', problem: 'Link closed' } : remote],
    'projects.list': [{ id: 'project' }, { id: 'other' }],
    'bots.list': [agent, checker, idle],
    'tasks.work': [run(agent.id, 'build'), { ...run(checker.id, 'check', 'other'), phase: 'checks' }, { ...run(idle.id, 'queued'), state: 'queued' }],
  }
  const peerReads: Record<string, unknown> = {
    ...stats,
    'nodes.load': { latest: null, series: [] },
    'router.status': { working: 0, limit: 2, builderSetting: 2, load: { cpuBusy: 22.27 }, hold: { kind: 'installing' } },
    'bots.list': [reviewer],
    'tasks.work': [{ ...run(reviewer.id, 'review-round'), phase: 'review' }],
  }
  const call = vi.spyOn(client, 'call').mockImplementation(async (method, args = []) => {
    if (method === 'tasks.list') return args[0] === 'project' ? board : extra
    if (method === 'nodes.call') {
      expect(args[0]).toBe(remote.id)
      if (remoteError) throw new Error(remoteError)
      if (args[1] === 'nodes.builderStatus') throw new Error('Builder status is unavailable.')
      return peerReads[String(args[1])]
    }
    if (!(method in localReads)) throw new Error(`Unexpected call ${method}`)
    return localReads[method]
  })
  return { client, call }
}

it('passes the coordinator tool’s charts and work data through the Home API', async () => {
  const { client } = fixture(undefined, true)
  const ctx = new Context()
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  try {
    for (const method of ['nodes.self', 'nodes.list', 'nodes.load', 'nodes.builderStatus', 'nodes.call', 'router.status', 'bots.list', 'tasks.work', 'tasks.list', 'projects.list']) {
      api.handlers[method] = (...args) => client.call(method, args)
    }
    const tool = await callTool(client, 'workload', { project: 'project' }) as {
      charts: unknown[]; computers: Record<string, unknown>[]; tasks: unknown[]
    }
    expect(await api.handlers['home.workload']!('project')).toEqual({
      load: tool.charts[0],
      openTasks: tool.charts[4],
      openTaskGroups: [
        { computerId: 'local', name: 'Laptop', tasks: [
          { id: 'build', name: 'Build it', code: 'TASK-1', status: 'In progress' },
          { id: 'unassigned', status: 'Backlog' },
        ] },
        { computerId: 'remote', name: 'Studio', tasks: [
          { id: 'review', name: 'Review it', code: 'TASK-2', status: 'Review' },
        ] },
      ],
      computers: tool.computers.map(computer => computer.online ? { ...computer, lastSeenAt: expect.any(Number) } : computer),
      tasks: tool.tasks,
    })
    const dashboard = await api.handlers['home.workload']!() as HomeWorkload
    expect(dashboard.computers.map(computer => computer.id)).toEqual(['local', 'remote'])
    expect(dashboard.openTaskGroups[0]?.tasks.map(task => task.id)).toContain('check')
  } finally {
    api.dispose()
    await ctx.fiber.dispose()
  }
})

it('returns compact project counts, live work, rounded load, and chart series', async () => {
  const { client, call } = fixture()
  expect(tools.find(tool => tool.name === 'workload')?.inputSchema).toMatchObject({
    properties: { project: { type: 'string' } }, required: [],
  })
  const answer = await callTool(client, 'workload', { project: 'project' })
  expect(answer).toMatchObject({
    project: 'project',
    computers: [
      {
        ...local, online: true, lastSeenAt: expect.any(Number), cores: 8,
        loadAverage: [12.3, 4.6, 3.1], loadPerCorePercent: [154.3, 56.9, 39.1],
        cpuBusyPercent: 91.2, memoryFreePercent: 18.3, swapUsedPercent: 2.8,
        builderSlots: { used: 1, allowed: 3, setting: 'auto' },
        agents: [
          { ...agent, activity: 'building', task: { code: 'TASK-1', name: 'Build it', column: 'In progress' } },
          { ...checker, activity: 'checking', task: { code: 'TASK-5', name: 'Check it', column: 'In progress' } },
          { ...idle, activity: 'idle', task: null },
        ],
      },
      {
        id: remote.id, online: true, lastSeenAt: expect.any(Number), cpuBusyPercent: 22.3, loadAverage: null, swapUsedPercent: null,
        builderSlots: { used: 0, allowed: 2, setting: 2 },
        builderHold: { kind: 'installing' },
        agents: [{ ...reviewer, model: 'default', activity: 'reviewing', task: { code: 'TASK-2', name: 'Review it', column: 'Review' } }],
      },
    ],
    tasks: [
      { computerId: local.id, byColumn: { Backlog: 1, 'In progress': 1, Review: 0, Done: 0 }, doneToday: 0, agents: [
        { agentId: agent.id, byColumn: { 'In progress': 1 } },
        { agentId: null, byColumn: { Backlog: 1 } },
      ] },
      { computerId: remote.id, byColumn: { Review: 1, Done: 2 }, doneToday: 1, agents: [{ agentId: agent.id, byColumn: { Review: 1, Done: 2 } }] },
    ],
    charts: [
      { title: expect.any(String), kind: 'bar', labels: ['Laptop', 'Studio'], series: [
        { label: '1 minute', values: [154.3, null] },
        { label: '5 minutes', values: [56.9, null] },
        { label: '15 minutes', values: [39.1, null] },
      ] },
      { title: expect.any(String), kind: 'bar', series: [{ label: 'CPU busy', values: [91.2, 22.3] }] },
      { title: expect.any(String), kind: 'stacked bar', labels: ['Laptop', 'Studio'], series: [
        { label: 'Backlog', values: [1, 0] },
        { label: 'In progress', values: [1, 0] },
        { label: 'Review', values: [0, 1] },
        { label: 'Done', values: [0, 2] },
      ] },
      { title: expect.any(String), kind: 'table', labels: ['Computer', 'Agent', 'Activity', 'Task code', 'Task name', 'Column'], series: [
        { label: agent.name, values: ['Laptop', 'Builder', 'building', 'TASK-1', 'Build it', 'In progress'] },
        { label: checker.name, values: ['Laptop', 'Checker', 'checking', 'TASK-5', 'Check it', 'In progress'] },
        { label: idle.name, values: ['Laptop', 'Idle', 'idle', null, null, null] },
        { label: reviewer.name, values: ['Studio', 'Reviewer', 'reviewing', 'TASK-2', 'Review it', 'Review'] },
      ] },
      { title: 'Open tasks by computer', kind: 'pie', slices: [
        { label: 'Laptop', value: 2, percent: 67 },
        { label: 'Studio', value: 1, percent: 33 },
      ] },
      { title: 'Agent status across computers', kind: 'pie', slices: [
        { label: 'Busy', value: 3, percent: 75 },
        { label: 'Idle', value: 1, percent: 25 },
      ] },
    ],
  })
  expect(JSON.stringify(answer)).not.toMatch(/older sample|private run output/)
  expect((answer as { computers: { lastSeenAt: number }[] }).computers[1]?.lastSeenAt).toBeGreaterThan(remote.lastSeenAt)
  expect(call).not.toHaveBeenCalledWith('projects.list')
  expect(call).toHaveBeenCalledWith('nodes.call', ['remote', 'nodes.load', [expect.any(Number)]])
})

it('keeps a computer that stops answering and includes its board counts', async () => {
  const { client, call } = fixture('The linked computer did not answer.')
  expect(await callTool(client, 'workload', {})).toMatchObject({
    project: null,
    computers: [
      { id: local.id, online: true },
      { id: remote.id, online: false, lastSeenAt: 123, version: remote.version,
        reason: 'The linked computer did not answer.', cpuBusyPercent: null,
        builderSlots: { used: null, allowed: null, setting: null }, agents: [] },
    ],
    tasks: [
      { computerId: local.id, byColumn: { Backlog: 1, 'In progress': 2 } },
      { computerId: remote.id, doneToday: 1, byColumn: { Done: 2 } },
    ],
  })
  expect(call).toHaveBeenCalledWith('tasks.list', ['project'])
  expect(call).toHaveBeenCalledWith('tasks.list', ['other'])
})

it('uses the linked computer’s saved agents without showing them as idle', async () => {
  const { client, call } = fixture(undefined, true)
  expect(await callTool(client, 'workload', { project: 'project' })).toMatchObject({
    computers: [
      { id: local.id, online: true },
      { id: remote.id, online: false, reason: 'Link closed', lastSeenAt: 123,
        agents: [{ id: reviewer.id, activity: null, task: null }] },
    ],
    charts: expect.arrayContaining([
      { title: 'Agent status across computers', kind: 'pie', slices: [
        { label: 'Busy', value: 2, percent: 67 },
        { label: 'Idle', value: 1, percent: 33 },
      ] },
    ]),
  })
  expect(call.mock.calls.filter(([method]) => method === 'nodes.call')).toEqual([
    ['nodes.call', [remote.id, 'bots.list', []]],
  ])
})
