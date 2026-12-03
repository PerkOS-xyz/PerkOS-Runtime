import { expect, it } from 'vitest'
import type { ChatMessage, CoordinationMessage, LiveTurnView, ProjectPlan, Task } from '../src/shared/contract'
import { compareInboxRows, inboxApprovalCount, inboxApprovals, projectConversationInbox, projectInbox, type InboxProjectSnapshot } from '../src/shared/inbox'

const project = { id: 'project', name: 'Project', orgId: 'business' }
const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id, projectId: project.id, name: id, prompt: '', status: 'Review', priority: 'Medium',
  result: 'Work finished', createdAt: 1, updatedAt: 20, ...patch,
})
const question = (id: string, patch: Partial<CoordinationMessage> = {}): CoordinationMessage => ({
  id, kind: 'question', to: 'person', from: 'studio', fromName: 'Studio', text: 'What should change?', ts: 30, ...patch,
})
const rows = (snapshot: Partial<InboxProjectSnapshot>) => projectInbox({
  project, sourceNode: 'laptop', tasks: [], ...snapshot,
}, 100)

it('projects person Review with board actions and omits automatic Review', () => {
  const person = task('person', {
    statusAt: 25, ownerNode: 'studio', ownerName: 'Studio', worktree: '/task',
    reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.',
  })
  expect(rows({ tasks: [
    person,
    task('repair', { reviewNotice: 'Reviewer timed out.' }),
    task('checking', { reviewNotice: 'Waiting for checks on TASK-88' }),
    task('reviewing', { reviewAttempt: 'pending' }),
    task('running'),
  ], activeIds: new Set(['running']) })).toEqual([
    expect.objectContaining({
      kind: 'task', task: person, sourceNode: 'studio', sourceName: 'Studio', since: 25,
      actions: [
        { kind: 'approve', label: 'Approve and open a pull request' },
        { kind: 'send-back', requiresNote: true },
      ],
    }),
  ])
})

it('offers current ready merge actions and omits active and automatic merges', () => {
  const request = { id: 'request', state: 'ready', head: 'head', pr: 'https://github.com/o/r/pull/7', reason: '', summary: '' }
  const ready = task('ready', { dispatchState: 'awaiting_merge', mergeRequest: request })
  const settings = { ...project, merger: { nodeId: 'studio', agentId: 'merger', name: 'Studio' }, mergeAfterApproval: true }
  expect(rows({ project: settings, tasks: [
    ready,
    task('merging', { ...ready, id: 'merging', mergeRequest: { ...request, state: 'merging' } }),
    { ...ready, id: 'active' },
    { ...ready, id: 'auto', approvalBy: 'person', approvedHead: 'head' },
    { ...ready, id: 'owner', ownerNode: 'laptop', approvalBy: 'reviewer' },
  ], activeIds: new Set(['active']) })).toEqual([
    expect.objectContaining({
      task: ready,
      actions: [
        { kind: 'open-pull-request', pr: request.pr },
        { kind: 'merge', requestId: 'request' },
        { kind: 'decline-merge', requestId: 'request' },
      ],
    }),
  ])
})

it('keeps independent questions and attaches matching reminders to the task decision', () => {
  const review = task('review', { statusAt: 20, reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' })
  const reminder = question('reminder', { taskId: review.id, review: true, text: 'Stopped after 3 reviewer rounds' })
  const first = question('first', { taskId: review.id, review: true, text: 'Use port 3000?', ts: 40 })
  const second = question('second', { taskId: review.id, review: true, text: 'Use port 3001?', ts: 50 })
  expect(rows({ tasks: [review], messages: [first, second, reminder] })).toEqual([
    expect.objectContaining({ kind: 'question', message: second, since: 50, sourceNode: 'studio' }),
    expect.objectContaining({ kind: 'question', message: first, since: 40 }),
    expect.objectContaining({ kind: 'task', task: review, reminders: [reminder], since: 20 }),
  ])
})

it('identifies manual merge requests without promoting already merged PRs or automatic conflict repair', () => {
  const pr = 'https://github.com/o/r/pull/42'
  const manual = task('manual', {
    pr, dispatchState: 'awaiting_merge', reviewNotice: 'Needs a manual merge on GitHub: changes package-lock.json',
  })
  const repairing = task('repairing', {
    pr, dispatchState: 'awaiting_merge', approvalBy: 'person',
    mergeRequest: { id: 'mr', pr, head: 'abc', state: 'blocked', summary: '',
      reason: 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch' },
  })
  expect(rows({ tasks: [manual, repairing] }).filter(row => row.kind === 'task' && row.manualMergePr)).toEqual([
    expect.objectContaining({ task: manual, manualMergePr: pr }),
  ])
  expect(rows({ tasks: [{ ...manual, status: 'Done' }] })).toEqual([])
})

it('counts explicit approvals and unique confirmed manual merges for Home', () => {
  const open = 'https://github.com/o/r/pull/1'
  const merged = 'https://github.com/o/r/pull/2'
  const unknown = 'https://github.com/o/r/pull/3'
  const projected = rows({
    tasks: [
      task('person', { reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }),
      task('stopped', { status: 'In progress', dispatchState: 'failed', error: 'Checks failed' }),
      ...[open, open, merged, unknown].map((pr, i) => task('manual-' + i, {
        pr, dispatchState: 'awaiting_merge', reviewNotice: 'Needs a manual merge on GitHub: changes package-lock.json',
      })),
    ],
    messages: [question('independent')],
  })
  expect(inboxApprovalCount(projected, new Map())).toBe(1)
  expect(inboxApprovalCount(projected, new Map([[open, 'OPEN'], [merged, 'MERGED'], [unknown, 'UNKNOWN']]))).toBe(2)
})

it('puts sensitive merge decisions and their dependent work ahead of informational alerts', () => {
  const pr = 'https://github.com/o/r/pull/42'
  const gate = task('gate', {
    pr, approvedHead: 'abc', approvalBy: 'person', dispatchState: 'awaiting_merge', statusAt: 50,
    mergeRequest: { id: 'request', pr, head: 'abc', state: 'blocked', summary: '',
      reason: 'Needs a manual merge on GitHub: changes src/main/remote.ts (a sensitive path)' },
  })
  const board = rows({ project: { ...project, merger: { nodeId: 'studio', agentId: 'merger', name: 'Studio' } }, tasks: [
    task('old', { statusAt: 10 }),
    task('high', { priority: 'High', statusAt: 30 }),
    gate,
    task('next', { status: 'Backlog', parents: [gate.id] }),
    task('later', { status: 'Backlog', parents: ['next', gate.id] }),
    task('failed', { status: 'Backlog', dispatchState: 'failed' }),
  ], messages: [question('alert')] })

  expect(inboxApprovals(board, new Map())).toEqual([
    expect.objectContaining({ task: gate, waitingTasks: 2, actions: expect.arrayContaining([
      { kind: 'merge', requestId: 'sensitive:request:src/main/remote.ts', label: 'Approve and merge' },
    ]) }),
    expect.objectContaining({ task: expect.objectContaining({ id: 'high' }) }),
    expect.objectContaining({ task: expect.objectContaining({ id: 'old' }) }),
  ])
  expect(board.find(row => row.kind === 'task' && row.task === gate)).not.toHaveProperty('manualMergePr')
  expect(rows({ tasks: [gate] })[0]).toMatchObject({
    kind: 'task', task: gate, manualMergePr: pr,
    actions: expect.not.arrayContaining([expect.objectContaining({ kind: 'merge' })]),
  })
})

it('counts affected work for a pending decision on a task that is still waiting', () => {
  const waiting = task('waiting', { status: 'Backlog', parents: ['held'] })
  const ask = question('drop', { taskId: waiting.id, action: { kind: 'drop-wait', parentId: 'held', blockerId: 'held', label: 'Drop the wait' } })
  const board = rows({ tasks: [
    task('old', { statusAt: 10 }),
    task('held', { status: 'Backlog', dispatchState: 'held' }),
    waiting,
    task('next', { status: 'Backlog', parents: [waiting.id] }),
    task('closed', { status: 'Done', parents: [waiting.id] }),
  ], messages: [ask] })
  expect(inboxApprovals(board, new Map())[0]).toMatchObject({ kind: 'question', message: ask, waitingTasks: 1 })
})

it('groups keyed reminders by decision and keeps source records and the original waiting time', () => {
  const original = question('original', { key: 'checks', ts: 15 })
  const reminder = question('reminder', { key: 'checks', ts: 40, from: 'laptop', fromName: 'Laptop' })
  const separate = question('separate', { key: 'other', ts: 20 })
  const projected = rows({ messages: [reminder, separate, original] })
  expect(projected).toEqual([
    expect.objectContaining({ message: separate, since: 20 }),
    expect.objectContaining({ message: reminder, reminders: [original], since: 15, sourceNode: 'laptop' }),
  ])
  expect(projected[1]?.id).toBe(rows({ messages: [original] })[0]?.id)
})

it('preserves separate questions even with the same wording or a message ID shaped like a reminder key', () => {
  const review = task('review')
  const first = question(JSON.stringify([review.id, 'checks']), { taskId: review.id, ts: 40 })
  const second = question('second', { taskId: review.id, ts: 50 })
  const keyed = question('keyed', { taskId: review.id, key: 'checks', ts: 60 })
  expect(rows({ tasks: [review], messages: [first, second, keyed] }).filter(row => row.kind === 'question')).toEqual([
    expect.objectContaining({ message: keyed, reminders: [] }),
    expect.objectContaining({ message: second, reminders: [] }),
    expect.objectContaining({ message: first, reminders: [] }),
  ])
})

it('clears Done, resolved, and stale review questions and leaves rule proposals to Home', () => {
  const done = task('done', { status: 'Done' })
  const backlog = task('backlog', { status: 'Backlog' })
  const approved = task('approved', { dispatchState: 'awaiting_merge', reviewNotice: 'Approved by the person.' })
  const rule = question('rule', { taskId: backlog.id, action: { kind: 'accept-rule', label: 'Accept', rule: 'Run checks' } })
  expect(rows({ tasks: [done, backlog, approved], messages: [
    question('done-question', { taskId: done.id }),
    question('answered', { ok: true }),
    question('stale-review', { taskId: backlog.id, review: true }),
    question('approved-question', { taskId: approved.id }),
    question('lead', { to: 'lead' }),
    rule,
  ] })).toEqual([])
})

it('includes the proposed plan preview and excludes approved and materialized plans', () => {
  const plan: ProjectPlan = {
    id: 'plan', projectId: project.id, state: 'plan_proposed', byName: 'Studio', createdAt: 40,
    tasks: [{ id: 'child', name: 'Child', prompt: 'Build it', acceptance: 'It works', priority: 'Medium', deps: [] }],
  }
  expect(rows({ plan })).toEqual([
    expect.objectContaining({ kind: 'plan', plan, since: 40, sourceNode: 'laptop', sourceName: 'Studio', project }),
  ])
  expect(rows({ plan: { ...plan, state: 'approved' } })).toEqual([])
  expect(rows({ plan: { ...plan, state: 'materialized' } })).toEqual([])
})

it('orders equal timestamps by stable row identity across input orders', () => {
  const first = question('a')
  const second = question('b')
  expect(rows({ messages: [second, first] })).toEqual(rows({ messages: [first, second] }))
})

it('keeps separate approval requests, including matching IDs in other conversations and nodes', () => {
  const first = { id: 'first', tool: 'bash', reason: 'Run a command', state: 'asking', askedAt: 10 } as const
  const turn: LiveTurnView = {
    chatId: 'personal', turnId: 'turn', botId: 'agent', source: 'local', text: '', tools: [],
    approvals: [first, { ...first, id: 'second', askedAt: 20 }, { ...first, id: 'withdrawn', state: 'withdrawn' }],
  }
  const projected = projectConversationInbox([
    { sourceNode: 'studio', chatId: turn.chatId, turn },
    { sourceNode: 'laptop', chatId: turn.chatId, turn },
    { sourceNode: 'studio', chatId: 'project', project, turn: { ...turn, chatId: 'project' } },
  ])
  expect(projected.map(row => row.since)).toEqual([20, 20, 20, 10, 10, 10])
  expect(new Set(projected.map(row => row.id)).size).toBe(6)
  expect(projected).toContainEqual(expect.objectContaining({
    kind: 'approval', sourceNode: 'studio', chatId: 'project', project, turnId: 'turn', botId: 'agent', approval: first,
  }))
})

it('projects available proposals and orders mixed rows by time and then identity', () => {
  const proposal = (id: string, at: number, available = true): ChatMessage => ({
    id, role: 'assistant', content: '', at, card: { kind: 'proposal', intro: '', rows: [], available },
  })
  const history: ChatMessage[] = [
    proposal('pending', 30),
    proposal('unavailable', 60, false),
    proposal('completed-home', 70),
    { id: 'result-completed-home', role: 'assistant', content: 'Cancelled', at: 80 },
    proposal('completed-project', 90),
    { role: 'assistant', content: 'Done', at: 100, sparkyProposalResult: { proposalId: 'completed-project', outcomes: [] } },
  ]
  const conversations = [
    { sourceNode: 'studio', chatId: 'home', history },
    { sourceNode: 'laptop', chatId: 'home', history },
    { sourceNode: 'studio', chatId: 'project', project, history: [proposal('pending', 40)] },
  ]
  const projected = projectConversationInbox(conversations)
  expect(projected.map(row => row.since)).toEqual([40, 30, 30])
  expect(new Set(projected.map(row => row.id)).size).toBe(3)
  expect(projected[0]).toMatchObject({ kind: 'proposal', proposalId: 'pending', project, chatId: 'project', sourceNode: 'studio' })
  const board = rows({ messages: [question('newest', { ts: 50 }), question('tie')] })
  const mixed = [...projected, ...board].sort(compareInboxRows)
  expect(mixed.map(row => row.since)).toEqual([50, 40, 30, 30, 30])
  expect(mixed).toEqual([...board, ...projectConversationInbox([...conversations].reverse())].sort(compareInboxRows))
})
