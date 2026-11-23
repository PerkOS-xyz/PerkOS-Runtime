import { describe, expect, it } from 'vitest'
import type { Task, TaskReview } from '../src/shared/contract'
import {
  isHumanTaskAuthor, selectCrossProjectFilterOptions, selectMyAgentsWork, selectMyTasks,
  type CrossProjectProject, type CrossProjectSnapshot,
} from '../src/renderer/src/work/crossProjectViews'

const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id, projectId: 'p1', name: id, prompt: '', status: 'Backlog', priority: 'Medium',
  createdAt: 1, updatedAt: 2, ...patch,
})

const project = (id: string, tasks: Task[], patch: Partial<CrossProjectProject> = {}): CrossProjectProject => ({
  project: {
    projectId: id, orgId: 'home', name: 'Website',
    nodes: [
      { nodeId: undefined, orgId: 'home', name: 'Desk', short: 'Desk', state: 'idle', offline: false },
      { nodeId: 'peer', orgId: 'shared', name: 'Desk', short: 'Desk', state: 'idle', offline: false },
    ],
  },
  board: { tasks },
  ...patch,
})

describe('human task authors', () => {
  it.each(['person', 'person:window', 'person:Phone/Tablet', 'computer:peer/person', 'computer:peer/person:Phone/Tablet'])(
    'accepts %s', author => expect(isHumanTaskAuthor(author)).toBe(true),
  )

  it.each([undefined, '', 'sparky', 'reviewer', 'agent:person', 'coordinator:person', 'computer:peer',
    'computer:peer/agent:person', 'computer:peer/computer:other/person', 'person:'])(
    'rejects %s', author => expect(isHumanTaskAuthor(author)).toBe(false),
  )
})

describe('My tasks', () => {
  const waiting = { reason: 'Waiting for approval', personAction: 'Approve', name: 'Approve change' }
  const snapshot: CrossProjectSnapshot = {
    localComputerId: 'local',
    computers: [{ id: 'local', name: 'Desk' }, { id: 'peer', name: 'Desk' }],
    projects: [
      project('p2', [task('same', { projectId: 'p2', name: 'Other project', createdBy: 'person', createdOn: 'peer', updatedAt: 90 })],
        { businessName: 'Studio' }),
      project('p1', [
        task('same', { createdBy: 'computer:peer/person:Phone/Tablet', ownerNode: 'local', createdOn: 'peer' }),
        task('automation', { createdBy: 'sparky', ownerNode: 'peer' }),
        task('unknown'),
        task('new', { createdBy: 'person', updatedAt: 8 }),
        task('old', { createdBy: 'person', updatedAt: 4 }),
        task('done', { createdBy: 'person', status: 'Done', createdOn: 'peer' }),
        task('auto-done', { createdBy: 'sparky', status: 'Done' }),
      ], { businessName: 'Home', decisions: [
        { ...waiting, taskId: 'same', since: 20 },
        { ...waiting, taskId: 'automation' },
        { ...waiting, name: 'Merge turn stalled', since: 10 },
        { name: 'Self-repair', reason: 'Retrying' },
      ] }),
    ],
  }

  it('groups once per project and orders decisions ahead of recent tasks', () => {
    const groups = selectMyTasks(snapshot)
    expect(groups.map(group => group.source.project.projectId)).toEqual(['p1', 'p2'])
    const [first, second] = groups
    expect(first?.rows.map(row => row.name)).toEqual(['Merge turn stalled', 'same', 'automation', 'new', 'old'])
    expect(first?.rows[1]).toMatchObject({ createdByPerson: true, computerId: 'local', decisions: [{ personAction: 'Approve' }] })
    expect(first?.rows[2]?.createdByPerson).toBe(false)
    expect(first?.completed.map(row => row.taskId)).toEqual(['done'])
    expect(second?.rows[0]?.decisions).toEqual([])
    expect(first?.rows[1]?.key).not.toEqual(second?.rows[0]?.key)
  })

  it('combines project and computer filters using ownership, creation fallback and Unassigned', () => {
    const [group] = selectMyTasks(snapshot, { projectId: 'p1', computerId: 'peer' })
    expect(group?.rows.map(row => row.taskId)).toEqual(['automation'])
    expect(group?.completed.map(row => row.taskId)).toEqual(['done'])
    expect(selectMyTasks(snapshot, { projectId: 'p2', computerId: 'local' })).toEqual([])
    const [unassigned] = selectMyTasks(snapshot, { computerId: null })
    expect(unassigned?.rows.map(row => row.taskId)).toEqual(['new', 'old'])
  })

  it('keeps decisions without a board and suppresses stale decisions on a cached board', () => {
    const source = snapshot.projects[1]!
    const use = (patch: Partial<CrossProjectProject>) => selectMyTasks({
      ...snapshot, projects: [{ ...source, ...patch }],
    })[0]?.rows
    expect(use({ board: undefined })?.map(row => row.name)).toContain('Merge turn stalled')
    expect(use({ board: undefined, decisions: [
      { ...waiting, taskId: 'missing' },
      { ...waiting, taskId: 'missing', personAction: 'Resolve conflicts' },
    ] })).toMatchObject([{ taskId: 'missing', decisions: [
      { personAction: 'Approve' }, { personAction: 'Resolve conflicts' },
    ] }])
    expect(use({ board: { tasks: source.board!.tasks, stale: true } })?.map(row => row.taskId)).toEqual(['new', 'old', 'same'])
  })

  it('labels filters with business names and distinguishes same-named computers', () => {
    expect(selectCrossProjectFilterOptions(snapshot, 'tasks')).toEqual({
      projects: [{ id: 'p1', label: 'Website · Home' }, { id: 'p2', label: 'Website · Studio' }],
      computers: [{ id: 'local', label: 'Desk (local)' }, { id: 'peer', label: 'Desk (peer)' }, { id: null, label: 'Unassigned' }],
    })
  })
})

describe('My agents’ work', () => {
  const review = (projectId: string, taskId: string): TaskReview => ({
    id: 'same', projectId, taskId, round: 1, agentId: 'a', agentName: 'Amy', nodeId: 'local',
    nodeName: 'Desk', state: 'reviewing', note: '', createdAt: 1, source: 'fingerprint',
  })
  const run = { projectId: 'p1', taskId: 'same', agentId: 'a', state: 'working', text: '' } as const
  const snapshot: CrossProjectSnapshot = {
    localComputerId: 'local',
    projects: [
      project('p1', [task('same'), task('parent', { code: 'WEB-1', reviews: [review('p1', 'parent')] })]),
      project('p2', [task('other-parent', { projectId: 'p2', reviews: [review('p2', 'other-parent')] })]),
    ],
    computers: [
      { id: 'local', name: 'Desk', agents: [{ id: 'a', name: 'Amy' }, { id: 'q', name: 'Queued' }, { id: 'i', name: 'Idle' }],
        work: [
          { ...run, startedAt: 10 },
          { ...run, projectId: 'p2', phase: 'review', startedAt: 30 },
          { ...run, agentId: 'q', state: 'queued', startedAt: 10 },
        ] },
      { id: 'peer', name: 'Desk', agents: [{ id: 'a', name: 'Amy' }],
        work: [{ ...run, phase: 'review' }, { ...run, phase: 'checks' }] },
      { id: 'offline', name: 'Offline', offline: true, agents: [{ id: 'a', name: 'Cached' }], work: [run] },
      { id: 'unavailable', name: 'Lost feed', agents: [{ id: 'a', name: 'Unknown' }] },
      { id: 'gap', name: 'Missing roster', work: [
        { ...run, agentId: 'new', projectId: 'new-project', taskLabel: 'NEW-1' },
        { ...run, agentId: 'new', projectId: 'p2', taskLabel: 'Unresolved build' },
      ] },
      { id: 'empty', name: 'Offline without roster', offline: true },
    ],
  }

  it('uses project and run type for card lookup and reporting computer for agents', () => {
    const { rows, rosterGaps } = selectMyAgentsWork(snapshot, {}, 25)
    expect(rows.map(row => [row.computer.id, row.agent.name, row.status])).toEqual([
      ['local', 'Amy', 'working'], ['peer', 'Amy', 'working'], ['gap', 'new', 'working'],
      ['local', 'Queued', 'queued'], ['offline', 'Cached', 'offline'],
      ['local', 'Idle', 'idle'], ['unavailable', 'Unknown', 'unavailable'],
    ])
    const [local, peer, gap, queued, offline] = rows
    expect(local?.key).not.toEqual(peer?.key)
    expect(local?.working).toMatchObject([
      { task: { id: 'same' }, phase: 'building', elapsedMs: 15 },
      { task: { id: 'other-parent' }, phase: 'reviewing', elapsedMs: 0 },
    ])
    expect(peer?.working).toMatchObject([
      { task: { id: 'parent', code: 'WEB-1' }, phase: 'reviewing', elapsedMs: undefined },
      { task: { id: 'same' }, phase: 'checking', elapsedMs: undefined },
    ])
    expect(gap?.working).toMatchObject([
      { task: undefined, source: undefined, label: 'NEW-1' },
      { task: undefined, label: 'Unresolved build' },
    ])
    expect(queued?.queued).toMatchObject([{ phase: 'queued', elapsedMs: undefined }])
    expect(offline?.working).toEqual([])
    expect(rosterGaps.map(computer => computer.id)).toEqual(['gap', 'empty'])
  })

  it('combines filters and removes unrelated runs, idle agents and stale work', () => {
    const { rows } = selectMyAgentsWork(snapshot, { projectId: 'p1', computerId: 'local' })
    expect(rows.map(row => row.agent.id)).toEqual(['a', 'q'])
    expect(rows[0]?.working.map(({ run }) => run.projectId)).toEqual(['p1'])
    expect(selectMyAgentsWork(snapshot, { projectId: 'p2', computerId: 'peer' }).rows).toEqual([])
    expect(selectMyAgentsWork(snapshot, { projectId: 'p1', computerId: 'offline' }).rows).toEqual([])
    expect(selectCrossProjectFilterOptions(snapshot, 'agents').projects).toContainEqual({ id: 'new-project', label: 'new-project' })
  })
})
