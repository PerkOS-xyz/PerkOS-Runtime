import { describe, expect, it } from 'vitest'
import { activityStats, type ActivityReview } from '../src/shared/activity-stats'
import type { StatStep } from '../src/shared/stats'
import { causeOf } from '../src/main/core/health'
import { stepOf } from '../src/main/core/stats'
import { activityRange, formatAgentWeek, formatCheckWait, formatFailures, formatToday } from '../src/renderer/src/agents/activityFormat'

const minute = 60_000
const now = new Date(2026, 10, 17, 14, 5).getTime()
const range = activityRange(now)
const review = (id: string, state: ActivityReview['state'], extra: Partial<ActivityReview> = {}): ActivityReview =>
  ({ id, state, taskId: 'task', projectId: 'project', agentId: 'reviewer', nodeId: 'here', createdAt: now, ...extra })
const step = (name: StatStep['step'], at: number, extra: Partial<StatStep> = {}): StatStep =>
  ({ step: name, at, taskId: 'task', projectId: 'project', ...extra })

describe('activity summaries', () => {
  it('starts today at viewing-local midnight, keeps the offline timestamp, and marks unread parts', () => {
    expect(range.todayFrom).toBe(new Date(2026, 10, 17).getTime())
    const result = activityStats('here', range, [
      { id: 'done', status: 'Done', ownerNode: 'here', statusAt: range.todayFrom },
      { id: 'yesterday', status: 'Done', ownerNode: 'here', statusAt: range.todayFrom - 1 },
      { id: 'other', status: 'Done', ownerNode: 'away', statusAt: now },
    ], [], [review('ok', 'approved'), review('remote', 'approved', { nodeId: 'away' })], false)
    expect(formatToday(result, true, now)).toEqual({ done: '1 Done', rest: 'agents busy ? · 1 review', asOf: 'as of 14:05' })
    expect(formatToday(undefined, true, now)).toMatchObject({ done: '? Done', rest: 'agents busy ? · ? reviews' })
    const busy = activityStats('here', range, [], [
      step('task.run_finished', now, { ms: 6 * 60 * minute }),
      step('review.started', range.todayFrom - minute, { reviewId: 'r' }),
      step('review.verdict', range.todayFrom + 10 * minute, { reviewId: 'r' }),
    ], [], true)
    expect(formatToday(busy, false, now).rest).toBe('agents busy 6 h 10 min · 0 reviews')
  })

  it('hides zero failures, counts each task and cause once, and sorts causes with their fixes', () => {
    const timeout = causeOf('The reviewer timed out.')
    const signedOut = causeOf('Sign in to Codex.')
    const unavailable = causeOf('This runtime is not available.')
    const diff = causeOf('Waiting for you: diff too large for this reviewer.')
    expect(causeOf('private runtime output', 'unknown review failure')).toBe('unknown review failure')
    const result = activityStats('here', range, [], [], [
      review('1', 'failed', { cause: timeout }),
      review('2', 'failed', { cause: timeout }),
      review('3', 'failed', { cause: timeout, taskId: 'other' }),
      review('4', 'failed', { cause: signedOut }),
      review('5', 'failed', { cause: unavailable }),
      review('6', 'failed', { cause: diff }),
      review('7', 'failed', { cause: timeout, nodeId: 'away' }),
    ], true)
    expect(formatFailures([])).toBeUndefined()
    const line = formatFailures(result.today.failures)
    expect(line?.heading).toBe('5 reviews failed')
    expect(line?.causes[0]).toMatchObject({ label: 'timed out', count: 2, fix: { kind: 'agent', agentId: 'reviewer' } })
    expect(line?.causes).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'runtime not signed in', fix: { kind: 'settings' } }),
      expect.objectContaining({ label: 'runtime not available', fix: { kind: 'agent', agentId: 'reviewer' } }),
      expect.objectContaining({ label: 'diff too large', fix: { kind: 'task', taskId: 'task', projectId: 'project' } }),
    ]))
    expect(stepOf(JSON.stringify({ ts: new Date(now).toISOString(), event: 'review.failed', taskId: 'task', reviewId: 'r', data: { verdict: 'failed', reason: 'private' } })))
      .toMatchObject({ step: 'review.failed', reviewId: 'r' })
  })

  it('shows check wait only over ten minutes', () => {
    const result = activityStats('here', range, [], [
      step('check.started', now, { ms: 5 * minute }), step('check.started', now, { ms: 7 * minute }),
      step('check.started', range.todayFrom - 1, { ms: 9 * minute }),
    ], [], true)
    expect(formatCheckWait(result.today.checkWaitMs)).toBe('Checks waited 12 min behind other checks')
    expect(formatCheckWait(10 * minute)).toBeUndefined()
    expect(formatCheckWait(undefined)).toBeUndefined()
  })

  it('formats builder and reviewer weeks, omits idle agents, and counts Done over seven days', () => {
    const result = activityStats('here', range, [
      { id: 'task', ownerNode: 'here', agentId: 'builder', status: 'Done', statusAt: range.from },
      { id: 'old', ownerNode: 'here', agentId: 'builder', status: 'Done', statusAt: range.from - 1 },
    ], [step('task.done', range.from, { agentId: 'builder' })], [
      review('1', 'approved', { createdAt: range.from - 2, nodeId: 'away' }),
      review('2', 'sent back'),
      review('3', 'approved'),
      review('4', 'failed', { cause: 'the reviewer timed out' }),
    ], true)
    expect(result.week.builder?.done).toBe(1)
    expect(formatAgentWeek(result.week.builder, false)).toEqual({ done: '1 Done this week', text: '1 approved first time' })
    expect(formatAgentWeek(result.week.reviewer, true)).toEqual({
      text: 'Reviewed 3 · sent back 1 · approved 1', failed: 'failed 1', tooltip: 'timed out 1',
    })
    expect(formatAgentWeek(result.week.idle, false)).toBeUndefined()
  })
})
