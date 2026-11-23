import { describe, expect, it } from 'vitest'
import type { CoreEvent } from '../src/shared/contract'
import { addToast, toastOf, type Toast } from '../src/shared/toasts'

const event = {
  type: 'task/milestone', milestone: 'merged', projectId: 'project', taskId: 'task',
  code: 'P-1', name: 'Write the rules', at: 100,
} satisfies CoreEvent

describe('toastOf', () => {
  it.each([
    ['merged', 'P-1 merged', false],
    ['done', 'P-1 is done', false],
    ['sent-back', 'P-1 was sent back', false],
    ['failed', 'P-1 stopped', true],
    ['question', 'P-1 needs you', false],
  ] as const)('shows %s', (milestone, title, sticky) => {
    expect(toastOf({ ...event, milestone })).toEqual({
      id: 'project:task', projectId: 'project', taskId: 'task',
      title, body: event.name, sticky, at: event.at,
      ...(milestone === 'question' ? { durationMs: 15_000 } : {}),
    })
  })

  it.each([
    'approved', 'digest', 'review-cancelled', 'started', 'finished', 'needs-you',
  ] as const)('ignores %s', (milestone) => {
    expect(toastOf({ ...event, milestone })).toBeUndefined()
  })

  it('ignores non-milestone events', () => {
    expect(toastOf({ type: 'work/notice', projectId: 'project', announce: true })).toBeUndefined()
  })

  it('shows linked milestones and suppresses notices for the board on screen', () => {
    const wrapped = { type: 'node/event', nodeId: 'linked', event } satisfies CoreEvent
    expect(toastOf(wrapped, 'other')).toEqual(toastOf(event))
    expect(toastOf(wrapped, event.projectId)).toBeUndefined()
    expect(toastOf(event, event.projectId)).toBeUndefined()
  })

  it('falls back to A task and truncates the reason', () => {
    expect(toastOf({ ...event, code: undefined, reason: 'x'.repeat(141) })).toMatchObject({
      title: 'A task merged', body: 'x'.repeat(140),
    })
  })

  it('uses the task ID, then the message ID, then the event time', () => {
    expect(toastOf({ ...event, messageId: 'message' })?.id).toBe('project:task')
    expect(toastOf({ ...event, taskId: undefined, messageId: 'message' })?.id).toBe('project:message')
    expect(toastOf({ ...event, taskId: undefined })?.id).toBe('project:100')
  })
})

describe('addToast', () => {
  const notice = (id: string, sticky = false): Toast => ({
    id, projectId: 'project', title: id, sticky, at: 100,
  })
  const first = notice('first', true)
  const second = notice('second')
  const third = notice('third')
  const fourth = notice('fourth', true)

  it('replaces a matching ID in place without changing the input', () => {
    const list = [first, second, third]
    const update = { ...second, title: 'Updated', at: 200 }
    expect(addToast(list, update)).toEqual([first, update, third])
    expect(list).toEqual([first, second, third])
  })

  it('appends and drops the oldest toast at the default limit', () => {
    expect(addToast([first, second, third], fourth)).toEqual([second, third, fourth])
  })

  it('drops the oldest toast when all are sticky', () => {
    expect(addToast([first], fourth, 1)).toEqual([fourth])
  })
})
