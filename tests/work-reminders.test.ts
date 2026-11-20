import { describe, expect, it } from 'vitest'
import { workReminder } from '../src/shared/work-reminders'
import { waitingNotice } from '../src/main/notices'
import type { Task } from '../src/shared/contract'

const minute = 60_000
const task = (id: string): Task => ({ id, projectId: 'p', name: id, prompt: '', status: 'Review', priority: 'Medium', result: 'Done', createdAt: 0, updatedAt: 0 })
const input = { projectId: 'p', projectName: 'Runtime changes', self: 'local', hub: true, messages: [] }

describe('project reminders', () => {
  it('announces first sight and startup backlog, then at 15 minutes and every 30', () => {
    const first = workReminder(0, 3)
    expect(first.due).toBe(true)
    expect(workReminder(15 * minute - 1, 3, first.state).due).toBe(false)
    const second = workReminder(15 * minute, 3, first.state)
    expect(second.due).toBe(true)
    expect(workReminder(45 * minute - 1, 3, second.state).due).toBe(false)
    const third = workReminder(45 * minute, 3, second.state)
    expect(third.due).toBe(true)
    expect(workReminder(75 * minute, 3, third.state).due).toBe(true)
    expect(workReminder(80 * minute, 0, third.state)).toEqual({ due: false, state: undefined })
    expect(workReminder(81 * minute, 1).due).toBe(true)
  })

  it('builds one startup notice for three waiting tasks and updates after settlement', () => {
    const tasks = ['a', 'b', 'c'].map(task)
    expect(waitingNotice({ ...input, tasks }).notice?.title).toBe('3 tasks wait for you in Runtime changes')
    tasks[0] = { ...tasks[0]!, status: 'Done' }
    expect(waitingNotice({ ...input, tasks }).notice?.title).toBe('2 tasks wait for you in Runtime changes')
    expect(waitingNotice({ ...input, tasks: tasks.map(task => ({ ...task, status: 'Done' })) }).notice).toBeUndefined()
  })

  it('explains a review hold when every task needing review waits for the person', () => {
    const tasks = [...['a', 'b', 'c'].map(task), { ...task('d'), dispatchState: 'awaiting_merge' as const }]
    expect(waitingNotice({ ...input, tasks, autoRun: true, reviewLimit: 3 })).toMatchObject({ held: true, notice: { body: 'New tasks wait: 3 in review (limit 3), 1 awaiting merge (limit 6), 0 waiting for person (limit 6)' } })
    expect(waitingNotice({ ...input, tasks, autoRun: false, reviewLimit: 3 }).held).toBe(false)
    tasks[0] = { ...tasks[0]!, dispatchState: 'awaiting_merge' }
    expect(waitingNotice({ ...input, tasks, autoRun: true, reviewLimit: 3 }).held).toBe(false)
  })

  it('keeps automatic recovery and settled questions silent', () => {
    const failedChecks = { ...task('a'), reviewNotice: 'Waiting for you: checks: Tests' }
    const recovery = { ...input, tasks: [failedChecks], review: 'reviewer' as const }
    expect(waitingNotice(recovery)).toMatchObject({ count: 0, notice: undefined })
    expect(waitingNotice({ ...recovery, sparky: false }).count).toBe(1)
    expect(waitingNotice({ ...recovery, review: 'person' }).count).toBe(1)
    const messages = [{ id: 'q', kind: 'question' as const, from: 'local', fromName: 'Sparky', to: 'person' as const, text: 'Help', ts: 0, taskId: 'a' }]
    expect(waitingNotice({ ...input, tasks: [task('a')], messages }).count).toBe(1)
    expect(waitingNotice({ ...input, tasks: [{ ...task('a'), status: 'Done' }], messages }).notice).toBeUndefined()
    expect(waitingNotice({ ...input, tasks: [{ ...task('a'), reviewNotice: 'Merged by PerkOS Runtime' }] }).notice).toBeUndefined()
  })
})
