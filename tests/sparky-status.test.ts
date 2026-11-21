import { describe, expect, it } from 'vitest'
import type { CoordinationMessage, Project, Task, TaskReview } from '../src/shared/contract'
import { REVIEW_EXITS, noticeLine } from '../src/shared/review-exits'
import { actionLine, actionsFor, canDo, decisionForExit, DECISIONS, forDesk, newsText, type SparkyStatus, sparkyStatus, statusText } from '../src/shared/sparky-status'

const NOW = 1_800_000_000_000
const HOUR = 60 * 60_000
const project: Project = { id: 'p', orgId: 'o', name: 'Shop', goal: 'Sell coffee online.', review: 'reviewer', createdAt: 0, updatedAt: 0 }
const task = (number: number, patch: Partial<Task> = {}): Task => ({
  id: `t${number}`, code: `TASK-${number}`, projectId: 'p', name: `Task ${number}`, prompt: 'Do it.', status: 'Review', priority: 'Medium',
  ownerNode: 'self', agentId: 'builder', result: 'Done.', createdAt: 0, updatedAt: NOW - HOUR, ...patch,
})
const review = (id: string, state: TaskReview['state']): TaskReview => ({ id, projectId: 'p', taskId: 't9', round: 1, agentId: 'reviewer', agentName: 'Reviewer', nodeId: 'self', nodeName: 'Studio', state, note: '', createdAt: NOW, source: 'x' })
const question = (id: string, patch: Partial<CoordinationMessage>): CoordinationMessage => ({ id, kind: 'question', from: 'self', fromName: 'Studio', to: 'person', text: 'Needs you', ts: NOW, ...patch })

/** A board a busy afternoon leaves behind: one task in every kind of wait. */
function board(): { tasks: Task[]; messages: CoordinationMessage[] } {
  const tasks = [
    task(1, { status: 'Done', pr: 'https://github.com/shop/site/pull/12', mergeRequest: { id: 'm1', head: 'abc', pr: 'https://github.com/shop/site/pull/12', summary: '', state: 'merged', reason: '', mergedBy: 'Merged by PerkOS Runtime on Studio', mergedAt: NOW - 2 * HOUR } }),
    task(2, { status: 'Done', mergeRequest: { id: 'm2', head: 'abc', pr: 'https://github.com/shop/site/pull/3', summary: '', state: 'merged', reason: '', mergedAt: NOW - 3 * 24 * HOUR } }),
    task(3, { reviewNotice: 'The pull request has conflicts with the default branch.', pr: 'https://github.com/shop/site/pull/14' }),
    task(4, { reviewNotice: 'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit' }),
    task(5, { reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review.' }),
    task(6, { reviewNotice: 'Waiting for you: checks: npm test' }),
    task(7, { reviewNotice: 'Review was interrupted when PerkOS Runtime closed.' }),
    task(8, { reviewNotice: 'Waiting for you: it changes a sensitive path (package.json).' }),
    task(9, { reviewAttempt: 'r9', reviews: [review('r9', 'reviewing')] }),
    task(10, { status: 'In progress', result: undefined, dispatchState: 'working', ownerName: "Julio's Mac mini" }),
    task(11, { status: 'Backlog', result: undefined, parents: ['t5'] }),
    task(12, { status: 'Backlog', result: undefined, dispatchState: 'failed', error: 'the runtime crashed' }),
    task(13, { reviewNotice: 'The reviewer asks you to look: the checkout page on a phone' }),
  ]
  const messages = [
    question('q11', { taskId: 't11', text: 'TASK-11 waits for TASK-5, which is stuck in Review', action: { kind: 'drop-wait', label: 'Drop the wait', parentId: 't5' } }),
    question('q5', { taskId: 't5', text: 'TASK-5 stopped after 3 reviewer rounds', action: { kind: 'review-again', label: 'Review again' } }),
    question('qc', { text: 'Mac mini keeps failing its checks: disk full' }),
    question('old', { taskId: 't8', text: 'Already answered', ok: true }),
  ]
  return { tasks, messages }
}

const snapshot = (input: Partial<Parameters<typeof sparkyStatus>[0]> = {}): SparkyStatus => {
  const { tasks, messages } = board()
  return sparkyStatus({ project, tasks, messages, work: [{ taskId: 't10', projectId: 'p', agentId: 'builder', state: 'working', text: '', activity: 'Running npm test' }], agentName: id => (id === 'builder' ? 'Builder' : undefined), here: 'Studio', now: NOW, ...input })
}
const group = (status: SparkyStatus, decision: string) => status.groups.find(each => each.decision === decision)
const codes = (status: SparkyStatus, decision: string) => group(status, decision)?.items.map(item => item.code ?? item.name)

describe("a project's status for its Sparky chat", () => {
  it('lists an active merge stall among what needs the person with the window text', () => {
    const mergeStall = {
      since: NOW - HOUR, at: NOW,
      text: '6 approved tasks have been waiting for the merge turn since 2027-01-15 07:00 UTC. No merge recorded. The merge turn cannot be read.',
    }
    const input = { tasks: [], messages: [], work: [], mergeStall }
    const status = snapshot(input)
    expect(status.summary?.needsYou).toEqual([mergeStall.text])
    expect(group(status, 'decide')?.items).toMatchObject([{
      name: 'Merge turn stalled', reason: mergeStall.text, since: mergeStall.since, personAction: expect.any(String),
    }])
    expect(snapshot({ ...input, mergeStall: undefined }).summary?.needsYou).toEqual([])
  })

  it('uses the same task scope and open questions in the headline and decision groups', () => {
    const input = {
      project: { ...project, currentCycleId: 'p:cycle:2' },
      tasks: [
        task(1, { cycleId: 'p:cycle:2', code: undefined, name: 'Check checkout', status: 'Backlog' }),
        task(2, { status: 'Backlog' }),
        task(3, { cycleId: 'p:cycle:2', status: 'Done' }),
        task(4, { cycleId: 'p:cycle:2', status: 'Backlog' }),
        task(5, { cycleId: 'p:cycle:2', approvalBy: 'person', dispatchState: 'awaiting_merge', pr: 'https://github.com/shop/site/pull/5' }),
      ],
      messages: [
        question('current', { taskId: 't1' }),
        question('previous', { taskId: 't2' }),
        question('finished', { taskId: 't3' }),
        question('handled', { taskId: 't4', ok: true }),
        question('approved', { taskId: 't5' }),
      ],
      work: [],
    } satisfies Partial<Parameters<typeof sparkyStatus>[0]>
    const current = snapshot(input)
    expect(codes(current, 'decide')).toEqual(['Check checkout'])
    expect(current.summary?.needsYou).toEqual(codes(current, 'decide'))

    const complete = snapshot({
      ...input,
      details: { complete: true, changedAt: () => undefined, computers: new Map(), offline: new Map() },
    })
    expect(codes(complete, 'decide')).toEqual(['TASK-2', 'Check checkout'])
    expect(complete.summary?.needsYou).toEqual(codes(complete, 'decide'))
  })

  it('shows a timed-out merge as awaiting a retry', () => {
    const reason = 'Merge checks without this change: Stopped after 20 minutes (Tests)'
    const pr = 'https://github.com/shop/site/pull/12'
    const status = snapshot({
      project: { ...project, merger: { nodeId: 'self', agentId: 'reviewer', name: 'Studio' } },
      tasks: [task(1, { pr, approvalBy: 'person', dispatchState: 'awaiting_merge', mergeRequest: { id: 'm1', head: 'abc', pr, summary: '', state: 'blocked', reason } })],
      messages: [], work: [],
    })
    expect(codes(status, 'decide')).toBeUndefined()
    expect(group(status, 'running')?.items[0]?.reason).toContain(reason)
  })

  it('uses the current merge approval to tell whether a timed-out merge will retry', () => {
    const reason = 'Merge checks without this change: Stopped after 20 minutes (Tests)'
    const pr = 'https://github.com/shop/site/pull/12'
    const status = (approvedHead: string) => snapshot({
      project: { ...project, merger: { nodeId: 'self', agentId: 'reviewer', name: 'Studio' } },
      tasks: [task(1, { pr, approvalBy: 'person', approvedHead, dispatchState: 'awaiting_merge',
        mergeRequest: { id: 'm1', head: 'abc', pr, summary: '', state: 'blocked', reason } })],
      messages: [], work: [],
      details: { complete: true, changedAt: () => undefined, computers: new Map(), offline: new Map() },
    })
    expect(group(status('abc'), 'running')?.items[0]).toMatchObject({ causeCode: 'merge-check-timeout', repairing: true })
    expect(group(status('old'), 'decide')?.items[0]).toMatchObject({ repairing: false, personAction: expect.any(String) })
  })

  it('groups real-looking tasks by the decision they wait for, each with its plain reason', () => {
    const status = snapshot()
    expect(status.groups.map(each => each.decision)).toEqual(['look', 'decide', 'conflicts', 'too-large', 'rounds', 'checks', 'cancelled', 'waiting', 'running'])
    expect(codes(status, 'look')).toEqual(['TASK-13'])
    expect(codes(status, 'conflicts')).toEqual(['TASK-3'])
    expect(codes(status, 'too-large')).toEqual(['TASK-4'])
    expect(codes(status, 'rounds')).toEqual(['TASK-5'])
    expect(codes(status, 'checks')).toEqual(['TASK-6'])
    expect(codes(status, 'cancelled')).toEqual(['TASK-7'])
    expect(codes(status, 'waiting')).toEqual(['TASK-11'])
    expect(codes(status, 'running')).toEqual(['TASK-9'])
    // What fits nowhere else: a sensitive path, a task that stopped trying, a question about a computer.
    expect(codes(status, 'decide')).toEqual(['TASK-8', 'TASK-12', 'Computer health'])
    // The reason is the line the board's card shows, never the notice as the code wrote it.
    const conflicts = group(status, 'conflicts')!.items[0]!
    expect(conflicts.reason).toBe(noticeLine('The pull request has conflicts with the default branch.'))
    expect(conflicts.pr).toBe('https://github.com/shop/site/pull/14')
    expect(group(status, 'decide')!.items[1]!.reason).toBe('Stopped trying: the runtime crashed.')
    expect(group(status, 'running')!.items[0]!.reason).toBe('Reviewer is reviewing, round 1 of 3')
  })

  it('shows the project round limit on reviews in progress', () => {
    const status = snapshot({ project: { ...project, reviewRoundLimit: 4 } })
    expect(group(status, 'running')?.items[0]?.reason).toBe('Reviewer is reviewing, round 1 of 4')
  })

  it('joins Sparky\'s questions to their task, so a task shows once', () => {
    const status = snapshot()
    const rounds = group(status, 'rounds')!.items
    expect(rounds).toHaveLength(1)
    expect(rounds[0]!.messages).toEqual([{ id: 'q5', action: 'review-again' }])
    const wait = group(status, 'waiting')!.items[0]!
    expect(wait).toMatchObject({ taskId: 't11', parentId: 't5', messages: [{ id: 'q11', action: 'drop-wait' }] })
    // A settled question is not news.
    expect(status.groups.flatMap(each => each.items).some(item => item.messages?.some(message => message.id === 'old'))).toBe(false)
  })

  it('says what merged in the last day with its pull request, and what runs where', () => {
    const status = snapshot()
    expect(status.merged).toEqual([{ taskId: 't1', code: 'TASK-1', name: 'Task 1', pr: 'https://github.com/shop/site/pull/12', by: 'PerkOS Runtime on Studio', at: NOW - 2 * HOUR }])
    expect(status.running).toEqual([{ taskId: 't10', code: 'TASK-10', name: 'Task 10', agent: 'Builder', computer: 'Mac mini', state: 'working', activity: 'Running npm test' }])
    const text = statusText(status)
    expect(text).toContain('Merged in the last 24 hours: 1. Latest: TASK-1 Task 1 (PR #12)')
    expect(text).toContain('TASK-10 Task 10 · Running npm test · Builder · Mac mini')
    expect(text).toContain('Needs you: TASK-3')
  })

  it('reports tasks moved to In progress by hand as idle', () => {
    const status = snapshot({
      tasks: [task(14, { status: 'In progress', result: undefined })],
      details: { complete: true, changedAt: () => undefined, offline: new Map(), computers: new Map() },
    })
    expect(status.running).toMatchObject([{ taskId: 't14', state: 'idle' }])
    expect(status.running[0]).not.toHaveProperty('phase')
  })

  it.each(['person', undefined] as const)('keeps a person-approved open PR in the merging group (approvalBy=%s)', approvalBy => {
    const pr = 'https://github.com/shop/site/pull/552'
    const status = snapshot({
      tasks: [task(295, { approvalBy, dispatchState: 'awaiting_merge', pr, reviewNotice: 'Person decided.', ownerName: 'Studio' })],
      messages: [question('old', { taskId: 't295', text: 'The person stopped it' })],
    })
    expect(status.groups.map(group => group.decision)).toEqual(['running'])
    expect(group(status, 'running')?.items[0]).toMatchObject({ code: 'TASK-295', pr, reason: 'Approved by you, waiting for its merge' })
    expect(statusText(status)).toContain('Approved by you, waiting for its merge · Builder · Studio (PR #552)')
    expect(statusText(status)).not.toMatch(/stopped|cancelled/i)
  })

  it('counts all Done tasks and only names the three latest merges after the previous status', () => {
    const completed = Array.from({ length: 74 }, (_, index) => task(index + 1, {
      status: 'Done', statusAt: NOW - 100 + index,
      reviewNotice: index === 6 ? undefined : 'Merged by Builder.', updatedAt: NOW - 100 + index,
    }))
    const status = snapshot({
      tasks: [...completed, task(75, { status: 'Backlog', agentId: undefined, ownerNode: undefined })],
      messages: [], since: NOW - 95, freeComputers: ['Studio'],
    })
    expect(status.merged).toHaveLength(10)
    status.computers = [{ name: 'Mini', state: 'offline', waiting: [] }, { name: 'Busy', state: 'online', waiting: [] }]
    expect(statusText(status).split('\n')).toEqual([
      'Done 74 (74 in the last 24 hours) · Review 0 · In progress 0 · Backlog 1',
      'Nothing needs you now',
      'TASK-75 Task 75 · Backlog · Unassigned · No computer assigned',
      'Merged since the last status: 67. Latest: TASK-74 Task 74, TASK-73 Task 73, TASK-72 Task 72',
      'Computers: Mini is offline, Studio can take more work',
    ])
    expect(statusText({ ...status, computers: [], summary: { ...status.summary!, freeComputers: [] } }).split('\n')).toHaveLength(4)
  })

  it('reports current review activity, automatic repairs and the action that settles a question', () => {
    const since = NOW - 2 * HOUR
    const status = snapshot({
      details: {
        complete: true,
        changedAt: (field, id) => field === 'reviewNotice' && id === 't6' ? since : undefined,
        computers: new Map([['self', 'Studio']]),
        offline: new Map(),
      },
    })
    expect(group(status, 'running')?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'TASK-6', causeCode: 'checks-failed', since, repairing: true, personAction: undefined }),
      expect.objectContaining({ code: 'TASK-9', activity: { phase: 'review', agent: 'Reviewer', computer: 'Studio', state: 'working' } }),
    ]))
    expect(group(status, 'waiting')?.items[0]).toMatchObject({
      code: 'TASK-11', causeCode: 'blocked-by-task', repairing: false, personAction: 'Drop the wait',
    })
    expect(status.merged.map(item => item.code)).toEqual(['TASK-1', 'TASK-2'])
  })

  it('reports offline computers for active work without treating idle backlog cards as stuck', () => {
    const since = NOW - HOUR
    const status = snapshot({
      tasks: [task(1, { status: 'Backlog' }), task(2, { status: 'In progress', dispatchState: 'working' })],
      messages: [],
      details: {
        complete: true,
        changedAt: () => undefined,
        computers: new Map([['self', 'Studio']]),
        offline: new Map([['self', { name: 'Studio', lastSeenAt: since }]]),
      },
    })
    expect(status.running).toEqual([])
    expect(group(status, 'decide')?.items).toMatchObject([
      { code: 'TASK-2', causeCode: 'computer-offline', since, repairing: false, personAction: 'Bring Studio online.' },
    ])
  })

  it('gives the same snapshot for the same board, in the same order', () => {
    const one = snapshot()
    const { tasks, messages } = board()
    const two = snapshot({ tasks: [...tasks].reverse(), messages: [...messages].reverse() })
    expect(two).toEqual(one)
  })

  it('reads a ready task as the person\'s to look at in a project where the person reviews', () => {
    const status = sparkyStatus({ project: { ...project, review: 'person' }, tasks: [task(1)], messages: [], work: [], agentName: () => undefined, here: 'Studio', now: NOW })
    expect(status.groups).toEqual([{ decision: 'look', label: 'Look and approve', items: [{ taskId: 't1', code: 'TASK-1', name: 'Task 1', reason: 'Ready for your review.' }], more: 0 }])
  })

  it('knows a group for every notice the code writes', () => {
    for (const rule of REVIEW_EXITS) {
      const decision = decisionForExit(rule)
      if (rule.reason === 'merged') expect(decision).toBeUndefined()
      else expect(DECISIONS, rule.reason).toContain(decision)
    }
    expect(decisionForExit({ kind: 'person', reason: 'unknown' })).toBe('decide')
  })

  it('shows only the groups a desk has, and what needs the person in another one under Decide', () => {
    const status = snapshot({ groups: ['look', 'waiting'] })
    expect(status.groups.map(each => each.decision)).toEqual(['look', 'decide', 'waiting'])
    // Nothing that needs the person is hidden; what runs by itself is left out.
    expect(codes(status, 'decide')).toEqual(['TASK-3', 'TASK-4', 'TASK-5', 'TASK-6', 'TASK-7', 'TASK-8', 'TASK-12', 'Computer health'])
    expect(forDesk(snapshot(), undefined)).toEqual(snapshot())
  })
})

describe('the buttons on its cards', () => {
  const { tasks } = board()
  const find = (id: string): Task => tasks.find(each => each.id === id)!

  it('offer each group the actions that move it', () => {
    expect(actionsFor('look')).toEqual(['approve', 'send-back'])
    expect(actionsFor('waiting')).toEqual(['drop-wait', 'start'])
    expect(actionsFor('running')).toEqual([])
  })

  it('apply only to a task as it is now, by the board\'s own rules', () => {
    expect(canDo('approve', find('t3'), {}, tasks)).toBe(true)
    // A merged task never offers Approve, nor does one being merged.
    expect(canDo('approve', find('t1'), {}, tasks)).toBe(false)
    expect(canDo('approve', { ...find('t3'), dispatchState: 'awaiting_merge' }, {}, tasks)).toBe(false)
    expect(canDo('review-again', find('t7'), {}, tasks)).toBe(true)
    expect(canDo('review-again', find('t9'), {}, tasks)).toBe(false)
    expect(canDo('drop-wait', find('t11'), { parentId: 't5' }, tasks)).toBe(true)
    expect(canDo('drop-wait', find('t11'), { parentId: 't4' }, tasks)).toBe(false)
    // A task that waits for one not Done does not start; one that stopped trying does.
    expect(canDo('start', find('t11'), {}, tasks)).toBe(false)
    expect(canDo('start', find('t12'), {}, tasks)).toBe(true)
    expect(canDo('send-back', find('t6'), {}, tasks)).toBe(true)
    expect(canDo('send-back', find('t10'), {}, tasks)).toBe(false)
  })

  it('say in plain words what was done and what could not be', () => {
    expect(actionLine('approve', [{ label: 'TASK-3 Fix login' }, { label: 'TASK-4 Tests' }])).toBe('You approved TASK-3 Fix login and TASK-4 Tests.')
    expect(actionLine('drop-wait', [{ label: 'TASK-7', parent: 'TASK-2' }])).toBe('TASK-7 no longer waits for TASK-2.')
    expect(actionLine('send-back', [{ label: 'TASK-5' }], [], 'Split the change')).toBe('You sent TASK-5 back with your note: Split the change.')
    expect(actionLine('start', [{ label: 'A' }, { label: 'B' }, { label: 'C' }], [{ label: 'TASK-9', reason: 'It is being reviewed.' }])).toBe('You started A, B and C. TASK-9 could not: It is being reviewed.')
    expect(newsText([{ what: 'merged', taskId: 't1', code: 'TASK-1', name: 'Fix login', line: 'Merged (PR #12).' }, { what: 'sparky', name: 'Sparky', line: 'TASK-3: Sparky brings the latest main.' }])).toBe('TASK-1 Fix login: Merged (PR #12).\nTASK-3: Sparky brings the latest main.')
  })
})
