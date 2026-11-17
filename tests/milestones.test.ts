import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Milestones, type TaskMilestone } from '../src/main/milestones'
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

it('announces lifecycle moments once, in order, with only card metadata', () => {
  const { detector, events, file } = setup()
  let current = task
  const board = (patch: Partial<Task>) => { current = { ...current, ...patch, updatedAt: current.updatedAt + 1 }; detector.board(project, [current]); detector.board(project, [current]) }
  detector.board(project, [current], true)
  board({ status: 'In progress', startedBy: 'person' })
  board({ status: 'Review', result: 'PRIVATE RESULT' })
  board({ approvedHead: 'abc', dispatchState: 'awaiting_merge' })
  detector.decision(current, 'approved', 4, 'person')
  board({ mergeRequest: { id: 'm', head: 'abc', pr: 'url', summary: '', state: 'merged', reason: '' } })
  detector.decision(current, 'merged', 5)
  board({ status: 'Done', dispatchState: undefined })
  expect(events.map(e => e.milestone)).toEqual(['started', 'finished', 'approved', 'merged', 'done'])
  expect(events[0]).toMatchObject({ projectId: 'p', taskId: 't', code: 'TASK-1', name: 'Small task', by: 'person' })
  expect(JSON.stringify(events) + readFileSync(file, 'utf8')).not.toContain('PRIVATE')
  const restarted = new Milestones(file, 'self', e => events.push(e))
  restarted.board(project, [current], true)
  restarted.board(project, [current])
  restarted.decision(current, 'approved', 4)
  restarted.decision(current, 'merged', 5)
  expect(events).toHaveLength(5)
})

it('uses notice rules for person stops and ignores automatic repair', () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const waiting = { ...task, status: 'Review' as const, reviewNotice: 'Waiting for you: no GitHub destination' }
  detector.board(project, [waiting])
  detector.board(project, [waiting])
  expect(events.map(e => e.milestone)).toEqual(['needs-you'])
  const automatic = { ...waiting, reviewNotice: 'Waiting for you: checks: lint' }
  detector.board(project, [automatic])
  expect(events.map(e => e.milestone)).toEqual(['needs-you'])
  detector.board({ ...project, selfRepair: false }, [automatic])
  expect(events.map(e => e.milestone)).toEqual(['needs-you', 'needs-you'])
})

it('announces a fresh review again after a send-back, without snapshot duplicates', () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const review = { ...task, status: 'Review' as const, result: 'result' }
  detector.board(project, [review])
  detector.board(project, [{ ...task, feedback: 'Please revise' }])
  detector.board(project, [review])
  detector.board(project, [review])
  expect(events.map(e => e.milestone)).toEqual(['finished', 'sent-back', 'finished'])
})

it('never announces tasks owned elsewhere or without a known owner', () => {
  const { detector, events } = setup()
  for (const ownerNode of ['elsewhere', undefined]) {
    const foreign = { ...task, ownerNode, status: 'Review' as const, result: 'result', approvedHead: 'abc', error: 'error' }
    detector.board(project, [foreign])
    detector.decision(foreign, 'approved', 3)
    detector.decision(foreign, 'merged', 4)
    detector.questions('p', [{ id: 'q', kind: 'question', to: 'person', from: 'self', fromName: 'Here', taskId: 't', text: 'PRIVATE', ts: 5 }], [foreign])
  }
  expect(events).toEqual([])
})

it('sends questions once, including project questions, and preserves them on restart', () => {
  const { detector, events, file } = setup()
  const message: CoordinationMessage = { id: 'q', kind: 'question', to: 'person', from: 'self', fromName: 'Here', taskId: 't', text: 'PRIVATE', ts: 5 }
  detector.questions('p', [message], [task])
  detector.questions('p', [message], [task])
  detector.questions('p', [{ ...message, id: 'project', taskId: undefined }], [task])
  new Milestones(file, 'self', e => events.push(e)).questions('p', [message], [task])
  expect(events.map(e => e.milestone)).toEqual(['question', 'question'])
  expect(events[1]?.taskId).toBeUndefined()
  expect(JSON.stringify(events)).not.toContain('PRIVATE')
})

it('announces sent-back and failed again only after a new transition', () => {
  const { detector, events } = setup()
  detector.board(project, [task], true)
  const failed = { ...task, error: 'PRIVATE ERROR', dispatchState: 'failed' as const }
  detector.board(project, [failed])
  detector.board(project, [failed])
  detector.board(project, [{ ...task, feedback: 'PRIVATE NOTE' }])
  detector.board(project, [task])
  detector.board(project, [failed])
  expect(events.map(e => e.milestone)).toEqual(['failed', 'sent-back', 'failed'])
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
