import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Milestones, watchMilestones, type TaskMilestone } from '../src/main/milestones'
import { forwardEvents } from '../src/main/events'
import type { Project, Task, CoreEvent, CoordinationMessage } from '../src/shared/contract'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const project = { id: 'p', name: 'Runtime', review: 'reviewer' } as Project
const task: Task = { id: 't', code: 'TASK-1', projectId: 'p', name: 'Small task', prompt: 'PRIVATE PROMPT', ownerNode: 'self', status: 'Backlog', priority: 'Medium', createdAt: 1, updatedAt: 1 }
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'milestones-'))
  dirs.push(dir)
  const file = join(dir, 'milestones.json')
  const events: TaskMilestone[] = []
  return { file, events, detector: new Milestones(file, 'self', e => events.push(e)) }
}

it('publishes startup changes after seeding the first board', async () => {
  const { file } = setup()
  const reports: string[] = []
  let current = { ...task, status: 'In progress' } as Task
  const events: TaskMilestone[] = []
  async function start() {
    const ctx = new Context()
    ctx.provide('nodes')
    ctx.provide('projects')
    ctx.provide('coordinator')
    ctx.provide('projectChat')
    ctx.set('nodes', { self: () => ({ id: 'self' }) })
    ctx.set('projects', { list: () => [project], board: () => [current], task: () => current })
    ctx.set('coordinator', { messages: () => [] })
    ctx.set('projectChat', { report: (task: Task) => reports.push(task.id) })
    ctx.on('task/milestone', event => { events.push(event) })
    watchMilestones(ctx, dirname(file))
    await Promise.resolve()
    await ctx.fiber.dispose()
  }
  await start()
  expect(events).toEqual([])
  current = { ...current, status: 'Review', result: 'result', updatedAt: 2 }
  await start()
  await start()
  expect(events.map(event => [event.milestone, event.reason])).toEqual([['finished', undefined], ['needs-you', 'Ready for your review']])
  current = { ...current, status: 'Done', updatedAt: 3 }
  await start()
  await start()
  current = { ...current, id: 'merged', pr: 'https://github.com/a/b/pull/1', proof: [{ label: 'Merged', status: 'passed', at: 4 }] }
  await start()
  await start()
  expect(reports).toEqual(['t', 'merged'])
})

it('announces lifecycle moments once, in order, with only card metadata', async () => {
  const { detector, events, file } = setup()
  let current = task
  const board = (patch: Partial<Task>) => { current = { ...current, ...patch, updatedAt: current.updatedAt + 1 }; detector.board(project, [current]); detector.board(project, [current]) }
  detector.board(project, [current], true)
  board({ status: 'In progress', startedBy: 'person' })
  board({ status: 'Review', result: 'PRIVATE RESULT' })
  board({ dispatchState: 'awaiting_merge' })
  detector.decision(current, 'approved', 4, 'person')
  await Promise.resolve()
  board({ approvedHead: 'abc' })
  board({ proof: [{ label: 'Merged', status: 'passed', at: 5 }] })
  detector.decision(current, 'merged', 5, 'merger')
  await Promise.resolve()
  board({ pr: 'url' })
  board({ mergeRequest: { id: 'm', head: 'abc', pr: 'url', summary: '', state: 'merged', reason: '' } })
  detector.decision(current, 'merged', 5)
  board({ status: 'Done', dispatchState: undefined })
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['started', 'finished', 'needs-you', 'approved', 'merged', 'done'])
  expect(events[0]).toMatchObject({ projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', by: 'person' })
  expect(events.find(e => e.milestone === 'approved')?.by).toBe('person')
  expect(events.find(e => e.milestone === 'merged')?.by).toBe('merger')
  expect(JSON.stringify(events) + readFileSync(file, 'utf8')).not.toContain('PRIVATE')
  const restarted = new Milestones(file, 'self', e => events.push(e))
  restarted.board(project, [current], true)
  restarted.board(project, [current])
  restarted.decision(current, 'approved', 4)
  restarted.decision(current, 'merged', 5)
  await Promise.resolve()
  expect(events).toHaveLength(6)
})

it('shares decision edges with early journal entries and rearms after they clear', async () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const approved = { ...task, dispatchState: 'awaiting_merge' as const }
  const merged = { ...approved, proof: [{ label: 'Merged', status: 'passed' as const, at: 4 }] }
  for (let cycle = 0; cycle < 2; cycle++) {
    // The journal can arrive before the board has its head or PR URL.
    detector.decision(task, 'approved', 2, 'person')
    detector.board(project, [approved])
    detector.board(project, [{ ...approved, approvedHead: 'same-head' }])
    detector.decision(approved, 'merged', 4, 'merger')
    detector.board(project, [merged])
    detector.board(project, [{ ...merged, approvedHead: 'same-head', pr: 'same-url' }])
    detector.board(project, [task])
  }
  await Promise.resolve()
  expect(events.map(e => [e.milestone, e.by])).toEqual([
    ['approved', 'person'], ['merged', 'merger'],
    ['approved', 'person'], ['merged', 'merger'],
  ])
})

it('reports merge summaries in fallback order and reports Done only for work without a PR', async () => {
  const { detector, events, file } = setup()
  const pr = 'https://github.com/a/b/pull/1'
  const mergeRequest = { id: 'merge', head: 'head', pr, state: 'merged', summary: 'Legacy summary', reason: 'PRIVATE DIFF' }
  const merged = { ...task, status: 'Done' as const, mergeRequest, result: 'PRIVATE RESULT', reviewNotice: 'Merged by PerkOS Runtime PRIVATE NOTICE' }
  detector.board(project, [
    { ...merged, id: 'new', changeSummary: 'The new summary' },
    { ...merged, id: 'legacy', changeSummary: '  ' },
    { ...merged, id: 'fallback', mergeRequest: { ...mergeRequest, summary: '' } },
    { ...task, id: 'local', status: 'Done', result: 'PRIVATE RESULT' },
  ])
  await Promise.resolve()
  expect(events.filter(e => e.milestone === 'merged').map(e => [e.summary, e.pr])).toEqual([
    ['The new summary', pr], ['Legacy summary', pr], ['Small task', pr],
  ])
  expect(events.filter(e => e.milestone === 'done').map(e => [e.summary, e.pr])).toEqual([
    [undefined, undefined], [undefined, undefined], [undefined, undefined], ['Small task', undefined],
  ])
  expect(JSON.stringify(events)).not.toContain('PRIVATE')
  const persisted = Object.values(JSON.parse(readFileSync(file, 'utf8')))
  expect(persisted.length).toBeGreaterThan(0)
  for (const hash of persisted) expect(hash).toMatch(/^[a-f0-9]{64}$/)
})

it('uses notice rules for person stops and ignores automatic repair', async () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const waiting = { ...task, status: 'Review' as const, reviewNotice: 'Waiting for you: no GitHub destination' }
  detector.board(project, [waiting])
  detector.board(project, [waiting])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['needs-you'])
  const automatic = { ...waiting, reviewNotice: 'Waiting for you: checks: lint' }
  detector.board(project, [automatic])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['needs-you'])
  detector.board({ ...project, selfRepair: false }, [automatic])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['needs-you', 'needs-you'])
})

it('announces a fresh review again after a send-back, without snapshot duplicates', async () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const review = { ...task, status: 'Review' as const, result: 'result' }
  detector.board(project, [review])
  detector.board(project, [{ ...task, feedback: 'Please revise' }])
  detector.board(project, [review])
  detector.board(project, [review])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['finished', 'needs-you', 'sent-back', 'finished', 'needs-you'])
})

it('never announces tasks owned elsewhere or without a known owner', async () => {
  const { detector, events } = setup()
  for (const ownerNode of ['elsewhere', undefined]) {
    const foreign = { ...task, ownerNode, status: 'Review' as const, result: 'result', approvedHead: 'abc', error: 'error' }
    detector.board(project, [foreign])
    detector.decision(foreign, 'approved', 3)
    detector.decision(foreign, 'merged', 4)
    detector.questions('p', [{ id: 'q', kind: 'question', to: 'person', from: 'self', fromName: 'Here', taskId: 't', text: 'PRIVATE', ts: 5 }], [foreign])
  }
  await Promise.resolve()
  expect(events).toEqual([])
})

it('sends questions once, including project questions, and preserves them on restart', async () => {
  const { detector, events, file } = setup()
  const message: CoordinationMessage = { id: 'q', kind: 'question', to: 'person', from: 'self', fromName: 'Here', taskId: 't', text: 'PRIVATE', ts: 5 }
  detector.questions('p', [message], [task])
  detector.questions('p', [message], [task])
  detector.questions('p', [{ ...message, id: 'project', taskId: undefined }], [task])
  new Milestones(file, 'self', e => events.push(e)).questions('p', [message], [task])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['question', 'question'])
  expect(events[1]?.taskId).toBeUndefined()
  // Each names its message, so two questions that are not a task's stay apart.
  expect(events.map(e => e.messageId)).toEqual(['q', 'project'])
  expect(JSON.stringify(events)).not.toContain('PRIVATE')
})

it('announces sent-back and failed again only after a new transition', async () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const failed = { ...task, error: 'PRIVATE ERROR', dispatchState: 'failed' as const }
  detector.board(project, [failed])
  detector.board(project, [failed])
  detector.board(project, [{ ...task, feedback: 'PRIVATE NOTE' }])
  detector.board(project, [task])
  detector.board(project, [failed])
  await Promise.resolve()
  expect(events.map(e => e.milestone)).toEqual(['needs-you', 'failed', 'sent-back', 'needs-you', 'failed'])
})

it('forwards local milestones and passes linked milestones in their existing envelope', async () => {
  const ctx = new Context()
  const sent: CoreEvent[] = []
  const off = forwardEvents(ctx, e => sent.push(e))
  const event: TaskMilestone = { type: 'task/milestone', projectId: 'p', taskId: 't', milestone: 'finished', at: 2 }
  ctx.emit('task/milestone', event)
  ctx.emit('nodes/event', 'other', event)
  expect(sent).toEqual([event, { type: 'node/event', nodeId: 'other', event }])
  off()
  await ctx.fiber.dispose()
})

it('announces conflicts and new reasons, and leaves check waits and open questions alone', async () => {
  const { detector, events, file } = setup()
  const waiting = { ...task, status: 'Review' as const, reviewNotice: 'Waiting for checks on main' }
  detector.board(project, [waiting], true)
  detector.board(project, [waiting])
  detector.questions('p', [{ id: 'q', kind: 'question', to: 'person', from: 'self', fromName: 'Here', taskId: 't', text: 'PRIVATE QUESTION', ts: 5 }], [waiting])
  detector.board(project, [{ ...waiting, conflicts: [{} as NonNullable<Task['conflicts']>[number]] }])
  detector.board(project, [{ ...waiting, reviewNotice: 'Waiting for you: ' + 'x'.repeat(200) }])
  detector.board(project, [{ ...waiting, reviewNotice: 'Waiting for you: ' + 'x'.repeat(200) }])
  await Promise.resolve()
  expect(events.map(event => [event.milestone, event.reason])).toEqual([
    ['question', undefined], ['needs-you', 'Changed on two computers'], ['needs-you', 'x'.repeat(160)],
  ])
  expect(readFileSync(file, 'utf8')).not.toContain('Changed on two computers')
})

it('says once when a review was cancelled, and again after the notice clears', async () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const cancelled = { ...task, status: 'Review' as const, result: 'result', reviewNotice: 'Review was cancelled because the task or project changed.' }
  detector.board(project, [cancelled])
  detector.board(project, [cancelled])
  detector.board(project, [{ ...cancelled, reviewNotice: undefined }])
  detector.board(project, [{ ...cancelled, reviewNotice: 'Review was interrupted when PerkOS Runtime closed.' }])
  // A review that stopped for another reason is not a cancelled one.
  detector.board(project, [{ ...cancelled, reviewNotice: 'Stopped after 3 reviewer rounds.' }])
  await Promise.resolve()
  expect(events.filter(e => e.milestone === 'review-cancelled')).toHaveLength(2)
})
