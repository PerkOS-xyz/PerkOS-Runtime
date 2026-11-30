import { expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { canMoveBeforeBuild, EXPIRED_TASK_LEASE_RULE, nextOwnerCounter, OWNER_SILENCE_MS, pickBuilder, placeNew, ROUTING_VERSION, routeMoves, staleTaskWrite, TASK_LEASE_TAKEOVER_MS, taskLease, taskLeaseExpired, whyNot, type RouteInput, type RouterStatus } from '../src/shared/routing'

it('renews the lease time without advancing the ownership counter', () => {
  const initial = taskLease('owner', 3, 10_000)
  const renewed = taskLease('owner', initial.counter, 70_000)

  expect(initial).toEqual({ ownerNode: 'owner', counter: 3, renewedAt: 10_000, expiresAt: 130_000 })
  expect(renewed).toEqual({ ownerNode: 'owner', counter: 3, renewedAt: 70_000, expiresAt: 190_000 })
  expect(staleTaskWrite(nextOwnerCounter(initial.counter), renewed.counter)).toBe(true)
})

it('allows takeover thirty minutes after renewal for the current owner of an in-progress task', () => {
  const task = { status: 'In progress', ownerNode: 'owner', ownerCounter: 3 } as const
  const start = 10_000
  const initial = taskLease('owner', 3, start)
  const deadline = start + TASK_LEASE_TAKEOVER_MS
  expect(TASK_LEASE_TAKEOVER_MS).toBe(30 * 60_000)
  expect(taskLeaseExpired(task, initial, initial.expiresAt)).toBe(false)
  expect(taskLeaseExpired(task, initial, deadline - 1)).toBe(false)
  expect(taskLeaseExpired(task, initial, deadline)).toBe(true)
  expect(taskLeaseExpired(task, taskLease('owner', 3, start + 60_000), deadline)).toBe(false)
  expect(taskLeaseExpired(task, undefined, deadline)).toBe(false)
  expect(taskLeaseExpired(task, { ...initial, renewedAt: NaN }, deadline)).toBe(false)
  expect(taskLeaseExpired({ ...task, ownerCounter: 4 }, initial, deadline)).toBe(false)
  expect(taskLeaseExpired({ ...task, ownerNode: 'other' }, initial, deadline)).toBe(false)
  expect(taskLeaseExpired({ ...task, status: 'Backlog' }, initial, deadline)).toBe(false)
})

it('raises the owner counter on transfer and refuses writes under the former counter', () => {
  const first = nextOwnerCounter()
  const next = nextOwnerCounter(first)
  expect(first).toBe(1)
  expect(next).toBe(first + 1)
  expect(staleTaskWrite(next, first)).toBe(true)
  expect(staleTaskWrite(next, next)).toBe(false)
})

it('accepts writes from a previous version with no owner counter', () => {
  expect(staleTaskWrite(undefined, undefined)).toBe(false)
  expect(staleTaskWrite(2, undefined)).toBe(false)
})

const older = { id: 'z', runtime: 'local', free: true, idleSince: 1 }
const newer = { id: 'a', runtime: 'remote', free: true, idleSince: 2 }
const neverUsed = { id: 'b', runtime: 'local', free: true }
const busy = { id: '0', runtime: 'remote', free: false }

it.each([
  { builders: [older, newer], want: { agentId: newer.id, runtime: older.runtime }, builder: newer, rule: 'wanted' },
  { builders: [older, newer, busy], want: { agentId: busy.id, runtime: newer.runtime }, builder: newer, rule: 'runtime' },
  { builders: [older, busy], want: { runtime: busy.runtime }, builder: older, rule: 'free' },
  { builders: [older, newer, busy], want: {}, builder: older, rule: 'idle' },
  { builders: [older, neverUsed, newer], want: { runtime: 'local' }, builder: neverUsed, rule: 'idle' },
  { builders: [older, { ...newer, idleSince: 1 }], want: {}, builder: { ...newer, idleSince: 1 }, rule: 'id' },
])('picks by $rule regardless of input order', ({ builders, want, builder, rule }) => {
  for (let index = 0; index < builders.length; index++) {
    const reordered = [...builders.slice(index), ...builders.slice(0, index)]
    expect(pickBuilder(reordered, want)).toEqual({ builder, rule })
    expect(pickBuilder(reordered.reverse(), want)).toEqual({ builder, rule })
  }
})

it('has no pick when there are no builders', () => {
  expect(pickBuilder([])).toBeUndefined()
})

const now = 600_000
const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id, projectId: 'p', name: id, prompt: '', priority: 'Medium', status: 'Backlog',
  ownerNode: 'owner', agentId: 'original', createdAt: 1, updatedAt: 1, ...patch,
})
const status = (nodeId: string, patch: Partial<RouterStatus> = {}): RouterStatus => ({
  nodeId, name: nodeId, at: now, version: ROUTING_VERSION, stopped: false, updating: false,
  updatePending: false, takes: true, limit: 3, working: 0, queued: 0,
  builders: [{ id: 'builder', name: 'Builder', runtime: 'local', free: true }],
  projects: { p: { folder: true, held: false, builders: ['builder'] } }, ...patch,
})
const input = (patch: Partial<RouteInput> = {}): RouteInput => ({
  project: { id: 'p' }, board: [task('ready')],
  statuses: { owner: status('owner', { working: 2, queued: 1 }), dest: status('dest') },
  agents: { owner: [{ id: 'original', runtime: 'local' }] }, promised: {}, refused: new Set(), now,
  ...patch,
})

const failedStart = task('failed start', {
  dispatchState: 'failed', firstStartedAt: 2, statusAt: 3, startedBy: 'person',
})

it('allows reassignment after a Backlog task fails to start without a task folder', () => {
  expect(canMoveBeforeBuild(failedStart)).toBe(true)
  expect(canMoveBeforeBuild({ ...failedStart, dispatchState: 'held' })).toBe(false)
})

it.each<Partial<Task>>([
  { worktree: '/task' },
  { branch: 'task-branch' },
  { attempt: { runNumber: 1, attemptId: 'attempt', runId: 'run', agentId: 'original' } },
  { changeSize: { files: 1, lines: 2, chars: 40 } },
  { result: 'The builder made changes.' },
  { failures: 2 },
])('refuses to reassign a failed task with recorded work or a task folder (%j)', patch => {
  expect(canMoveBeforeBuild({ ...failedStart, ...patch })).toBe(false)
})

it('filters stale project builder lists by the destination runtime’s access levels', () => {
  const dest = status('dest')
  dest.builders[0]!.accessLevels = ['full']
  const plan = input({ statuses: { ...input().statuses, dest } })
  expect(routeMoves(plan).moves).toEqual([])
  expect(routeMoves({ ...plan, project: { id: 'p', access: 'full' } }).moves).toMatchObject([{ to: { nodeId: 'dest' } }])

  const placing = { ...plan, statuses: { dest }, board: [task('new', { agentId: undefined, placement: { at: now } })] }
  expect(placeNew(placing)).toEqual([])
  expect(placeNew({ ...placing, project: { id: 'p', access: 'full' } })).toMatchObject([{ to: { nodeId: 'dest' } }])
})

it('moves an Ask-first task away from a computer whose assigned Grok is its only builder', () => {
  const grok = { id: 'original', name: 'Grok', runtime: 'grok', accessLevels: ['ask', 'full'] as const, free: true }
  const owner = status('owner', { builders: [grok], projects: { p: { folder: true, held: false, builders: [grok.id] } } })
  const plan = input({ statuses: { owner, dest: status('dest') } })
  expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'dest', agentId: 'builder' } }])
  expect(routeMoves({ ...plan, project: { id: 'p', access: 'full' } }).moves).toEqual([])
})

it('routes waiting work away from a computer that cannot read the project on GitHub', () => {
  const blocked = status('owner', { projects: { p: { folder: true, held: false, builders: ['builder'], githubAccessBlocked: true } } })
  const plan = input({ statuses: { owner: blocked, dest: status('dest') } })
  expect(whyNot('owner', plan)).toBe('held there')
  expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'dest', agentId: 'builder' } }])
})

it('routes an expired lease even when the owner is answering and has capacity', () => {
  const running = task('running', { status: 'In progress', dispatchState: 'working' })
  const plan = input({
    board: [running], expiredLeases: new Set([running.id]),
    statuses: { owner: status('owner'), dest: status('dest') },
  })
  expect(routeMoves(plan).moves).toMatchObject([{ taskId: running.id, to: { nodeId: 'dest' }, rule: EXPIRED_TASK_LEASE_RULE }])
})

it.each(['editing files', 'running the project check'])('skips a destination whose only builder cannot perform %s', capability => {
  const dest = status('dest')
  const plan = input({ statuses: { ...input().statuses, dest } })
  expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'dest', agentId: 'builder' } }])
  dest.builders[0]!.buildAccessNotice = 'Access check failed for ' + capability + '.'
  expect(routeMoves(plan).moves).toEqual([])
})

it('places behind the first parent even when its computer is full and its builder is busy', () => {
  const pending = task('new', { agentId: undefined, placement: { at: now }, parents: ['first', 'second'] })
  const parent = status('dest', { working: 3, builders: [{ ...status('dest').builders[0]!, free: false }] })
  const plan = input({
    board: [pending, task('first', { ownerNode: 'dest' }), task('second')],
    statuses: { owner: status('owner'), dest: parent },
  })
  expect(placeNew(plan)).toEqual([{ taskId: 'new', from: 'owner', to: { nodeId: 'dest', name: 'dest' }, reason: 'parent' }])
})

it('balances never-started Backlog tasks per slot', () => {
  const pending = task('new', { agentId: undefined, placement: { at: now } })
  const plan = input({
    board: [pending, task('other'), task('dest-one', { ownerNode: 'dest' }), task('dest-two', { ownerNode: 'dest' }),
      task('started', { ownerNode: 'dest', firstStartedAt: 2 }), task('done', { ownerNode: 'dest', status: 'Done' })],
    statuses: { owner: status('owner', { limit: 2 }), dest: status('dest', { limit: 5 }) },
  })
  const placements = placeNew(plan)
  expect(placements).toMatchObject([{ to: { nodeId: 'dest' }, reason: 'count' }])
  expect(placeNew(plan)).toEqual(placements)
})

it('breaks equal loads by computer id and counts each assignment in the batch', () => {
  const plan = input({
    board: ['first', 'second'].map(id => task(id, { agentId: undefined, placement: { at: now } })),
    statuses: { owner: status('owner'), dest: status('dest') },
  })
  const placements = placeNew(plan)
  expect(placements).toMatchObject([
    { taskId: 'first', to: { nodeId: 'dest' }, reason: 'count' },
    { taskId: 'second', to: { nodeId: 'owner' }, reason: 'count' },
  ])
  expect(placeNew({ ...plan, statuses: { dest: status('dest'), owner: status('owner') } })).toEqual(placements)
})

it('skips computers that are excluded, updating, or not answering', () => {
  const pending = task('new', { agentId: undefined, placement: { at: now }, parents: ['parent'] })
  const plan = input({
    board: [pending, task('parent', { ownerNode: 'excluded' })],
    settings: { excluded: ['excluded'] },
    statuses: { excluded: status('excluded'), updating: status('updating', { updating: true }), offline: undefined },
  })
  expect(placeNew(plan)).toEqual([])
  expect(placeNew({ ...plan, statuses: { ...plan.statuses, owner: status('owner') } })).toMatchObject([
    { to: { nodeId: 'owner' }, reason: 'count' },
  ])
})

it.each<[Partial<RouterStatus>, string]>([
  [{ working: 2, queued: 1 }, 'owner had no free slot (2 of 3 working, 1 queued).'],
  [{ updating: true }, 'owner was updating.'],
  [{ stopped: true }, 'owner was stopped.'],
  [{ working: 1, builders: [{ id: 'original', name: 'Original', runtime: 'local', free: false }] }, 'Original on owner was unavailable.'],
])('routes a ready task when its owner cannot start (%j)', (patch, text) => {
  const to = { nodeId: 'dest', name: 'dest', agentId: 'builder', agentName: 'Builder' }
  expect(routeMoves(input({ statuses: { owner: status('owner', patch), dest: status('dest') } }))).toEqual({
    moves: [{ taskId: 'ready', from: 'owner', to, rule: 'only candidate', text, candidates: [to] }], kept: [],
  })
})

it('routes an unassigned ready task when its owner has slots but all project builders are busy', () => {
  const owner = status('owner', { working: 1, builders: [{ id: 'builder', name: 'Builder', runtime: 'local', free: false }] })
  const plan = input({ board: [task('ready', { agentId: undefined })], statuses: { owner, dest: status('dest') } })
  expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'dest' }, text: 'owner had no free builder for the project.' }])
})

it.each([
  [status('owner'), 'owner can start it'],
  [undefined, 'owner not answering'],
] as const)('keeps the task when the reason is %s', (owner, reason) => {
  expect(routeMoves(input({ statuses: { owner, dest: status('dest') } }))).toEqual({
    moves: [], kept: [{ taskId: 'ready', reason }],
  })
})

it('routes an unstarted task once its owner has been silent for five minutes', () => {
  const plan = input({
    statuses: { dest: status('dest') },
    ownerAnswers: new Map([['owner', { name: 'Laptop', at: now - OWNER_SILENCE_MS }]]),
  })
  expect(routeMoves({ ...plan, now: now - 1 })).toEqual({
    moves: [], kept: [{ taskId: 'ready', reason: 'owner not answering' }],
  })
  expect(routeMoves(plan)).toMatchObject({
    moves: [{ taskId: 'ready', from: 'owner', to: { nodeId: 'dest' }, text: 'Laptop has not answered for at least five minutes.' }],
    kept: [],
  })
  expect(routeMoves({ ...plan, statuses: { ...plan.statuses, owner: status('owner') } }).kept)
    .toEqual([{ taskId: 'ready', reason: 'owner can start it' }])
})

it('keeps started, reviewed, failed and held tasks with a silent owner', () => {
  const board = [
    task('ready'),
    task('building', { status: 'In progress' }),
    task('review', { status: 'Review' }),
    task('failed', { dispatchState: 'failed' }),
    task('held', { dispatchState: 'held' }),
  ]
  const plan = input({
    board, statuses: { dest: status('dest') },
    ownerAnswers: new Map([['owner', { name: 'Laptop', at: now - OWNER_SILENCE_MS }]]),
  })
  expect(routeMoves(plan).moves.map(move => move.taskId)).toEqual(['ready'])
})

it.each<[Partial<Task>, RouteInput['settings'], string]>([
  [{ pin: { nodeId: 'owner' } }, {}, 'This task is pinned.'],
  [{ firstStartedAt: 2 }, {}, 'This task already started.'],
  [{}, { excluded: ['dest'] }, 'No other computer can take this task.'],
])('explains why a silent owner keeps a task (%j, %j)', (patch, settings, detail) => {
  expect(routeMoves(input({
    board: [task('ready', patch)], settings,
    statuses: { dest: status('dest') },
    ownerAnswers: new Map([['owner', { name: 'Laptop', at: now - OWNER_SILENCE_MS }]]),
  }))).toMatchObject({
    moves: [], kept: [{ taskId: 'ready', notice: `Waiting for Laptop to answer. ${detail}` }],
  })
})

it.each<[Partial<Task>, string]>([
  [{ pin: { nodeId: 'owner' } }, 'pinned'],
  [{ branch: 'work' }, 'started before'],
  [{ attempt: { runNumber: 1, attemptId: 'attempt', runId: 'run', agentId: 'original' } }, 'started before'],
  [{ statusAt: 2 }, 'started before'],
  [{ route: { moves: 2, at: 0, last: [] } }, 'moved twice'],
  [{ route: { moves: 1, at: now - 120_000, last: [] } }, 'moved lately'],
  [{}, 'refused lately'],
])('keeps protected tasks (%j)', (patch, reason) => {
  expect(routeMoves(input({ board: [task('ready', patch)], refused: new Set(['ready']) }))).toEqual({
    moves: [], kept: [{ taskId: 'ready', reason }],
  })
})

it.each<[Partial<RouterStatus> | undefined, Partial<RouteInput>, string]>([
  [undefined, {}, 'not answering'],
  [{ at: now - 50_000, stopped: true }, {}, 'old status'],
  [{ version: ROUTING_VERSION + 1 }, {}, 'other version'],
  [{ stopped: true, updating: true }, {}, 'stopped'],
  [{ updating: true }, {}, 'updating'],
  [{ takes: false }, { settings: { excluded: ['dest'] } }, 'takes none'],
  [{}, { settings: { excluded: ['dest'] } }, 'excluded'],
  [{ projects: {} }, {}, 'no folder'],
  [{ projects: { p: { folder: false, held: true, builders: [] } } }, {}, 'no folder'],
  [{ projects: { p: { folder: true, held: true, builders: [] } } }, {}, 'held there'],
  [{ projects: { p: { folder: true, held: false, builders: ['other'] } } }, {}, 'no builder'],
  [{}, { settings: { builders: [] } }, 'no builder'],
  [{}, { promised: { dest: { slots: 3, agents: ['builder'] } } }, 'no free slot'],
  [{}, { promised: { dest: { slots: 1, agents: ['builder'] } } }, 'no free builder'],
])('rejects an ineligible destination (%j, %j)', (patch, overrides, reason) => {
  const snapshot = input()
  const args = input({ ...overrides, statuses: { ...snapshot.statuses, dest: patch && status('dest', patch) } })
  expect(whyNot('dest', args)).toBe(reason)
  expect(routeMoves(args)).toEqual({ moves: [], kept: [{ taskId: 'ready', reason: 'no computer can take it' }] })
})

it('prefers the most free slots and uses the original runtime when slots are tied', () => {
  const snapshot = input()
  const freer = status('freer', { limit: 8, working: 6, builders: [{ id: 'builder', name: 'Remote', runtime: 'remote', free: true }] })
  const dest = status('dest', {
    working: 2,
    builders: [...freer.builders, { id: 'local', name: 'Local', runtime: 'local', free: true }],
    projects: { p: { folder: true, held: false, builders: ['builder', 'local'] } },
  })
  const args = { ...snapshot, statuses: { ...snapshot.statuses, dest, freer } }
  expect(routeMoves(args).moves[0]).toMatchObject({ to: { nodeId: 'freer' }, rule: 'free slots' })
  expect(routeMoves({ ...args, promised: { freer: { slots: 1, agents: [] } } }).moves[0])
    .toMatchObject({ to: { nodeId: 'dest', agentId: 'local' }, rule: 'runtime' })
})

it('uses the merger as a fallback by default and excludes it with never', () => {
  const snapshot = input({ project: { id: 'p', merger: { nodeId: 'dest' } } })
  const other = status('other', { builders: [{ id: 'builder', name: 'Remote', runtime: 'remote', free: true }] })
  expect(routeMoves({ ...snapshot, statuses: { ...snapshot.statuses, other } }).moves[0])
    .toMatchObject({ to: { nodeId: 'other' }, rule: 'not merger' })
  expect(routeMoves(snapshot).moves[0]?.to.nodeId).toBe('dest')
  const never = { ...snapshot, settings: { mergerBuilds: 'never' as const } }
  expect(whyNot('dest', never)).toBe('merger never builds')
  expect(routeMoves(never).moves).toEqual([])
})

it.each(['last', 'never'] as const)('moves work off a merger with room under %s when another computer can build', mergerBuilds => {
  const args = input({
    project: { id: 'p', merger: { nodeId: 'owner' } }, settings: { mergerBuilds },
    statuses: { owner: status('owner'), dest: status('dest') },
  })
  expect(routeMoves(args).moves[0]?.to.nodeId).toBe('dest')
  expect(routeMoves({ ...args, statuses: { owner: status('owner') } }).kept)
    .toEqual([{ taskId: 'ready', reason: 'owner can start it' }])
})

it('takes one trial task until the destination owns a Done task', () => {
  const snapshot = input({ board: [task('first'), task('second')] })
  expect(routeMoves(snapshot).moves.map(move => move.taskId)).toEqual(['first'])
  const received = task('first', { ownerNode: 'dest', route: { moves: 1, at: now, last: [] } })
  const board = [received, task('second')]
  expect(whyNot('dest', { ...snapshot, board })).toBe('on trial')
  expect(routeMoves({ ...snapshot, board }).moves).toEqual([])
  expect(routeMoves({ ...snapshot, board: [{ ...received, status: 'Done' }, task('second')] }).moves[0]?.taskId).toBe('second')
})

it('routes at most three tasks to distinct computers in priority and age order', () => {
  const board = [
    task('low', { priority: 'Low', parents: ['done'] }), task('medium'), task('new-high', { priority: 'High', createdAt: 2 }),
    task('old-high', { priority: 'High' }), task('done', { status: 'Done' }),
    task('blocked', { parents: ['low'] }), task('held', { dispatchState: 'held' }),
  ]
  const snapshot = input({ board })
  const statuses = { ...snapshot.statuses, a: status('a'), b: status('b'), c: status('c') }
  const args = { ...snapshot, statuses }
  const result = routeMoves(args)
  expect(result.moves.map(move => [move.taskId, move.to.nodeId])).toEqual([
    ['old-high', 'a'], ['new-high', 'b'], ['medium', 'c'],
  ])
  expect(result.moves[0]?.candidates.map(candidate => candidate.nodeId)).toEqual(['a', 'b', 'c'])
  expect(result.kept).toEqual([{ taskId: 'low', reason: 'move limit reached' }])
  expect(routeMoves({ ...args, board: [...board].reverse(), statuses: Object.fromEntries(Object.entries(statuses).reverse()) }))
    .toEqual(result)
  expect(args.promised).toEqual({})
  expect(routeMoves(args)).toEqual(result)
})

it('prefers no pending update, then fresh lower CPU load, then computer id', () => {
  const snapshot = input()
  const a = status('a', { load: { cpuBusy: 80, at: now } })
  const b = status('b', { load: { cpuBusy: 20, at: now } })
  const owner = snapshot.statuses.owner
  const pick = (left: RouterStatus, right: RouterStatus) => routeMoves({ ...snapshot, statuses: { owner, a: left, b: right } }).moves[0]
  expect(pick(a, { ...b, updatePending: true })).toMatchObject({ to: { nodeId: 'a' }, rule: 'update pending' })
  expect(pick(a, b)).toMatchObject({ to: { nodeId: 'b' }, rule: 'cpu' })
  expect(pick(a, { ...b, load: { cpuBusy: 20, at: now - 60_000 } })).toMatchObject({ to: { nodeId: 'a' }, rule: 'id' })
})

it('moves work away from zero slots and prefers a free builder to a reviewer-named runtime match', () => {
  const owner = status('owner', { limit: 0 })
  const local = { id: 'local', name: 'Local builder', runtime: 'ollama', role: 'builder', free: true }
  const reviewer = { id: 'named', name: 'Cloud Reviewer', runtime: 'local', role: 'builder', free: true }
  const cloud = { id: 'cloud', name: 'Cloud builder', runtime: 'remote', role: 'builder', free: true }
  const studio = status('studio', { limit: 0, builders: [local], projects: { p: { folder: true, held: false, builders: [local.id] } } })
  const dest = status('dest', { builders: [reviewer, cloud], projects: { p: { folder: true, held: false, builders: [reviewer.id, cloud.id] } } })
  const plan = input({ statuses: { owner, studio, dest } })
  expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'dest', agentId: cloud.id } }])
  expect(routeMoves({ ...plan, statuses: { owner, studio: { ...studio, limit: 1 } } }).moves)
    .toMatchObject([{ to: { nodeId: 'studio', agentId: local.id } }])
})
