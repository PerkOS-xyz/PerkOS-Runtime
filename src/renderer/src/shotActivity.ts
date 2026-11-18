import type { ActivityStats } from '../../shared/activity-stats'

export function shotActivity(done: number, reviewer = false): { activity: ActivityStats } {
  const timeout = { cause: 'the reviewer timed out', count: 3, taskId: 'task-1', projectId: 'demo', agentId: 'codex' }
  const signedOut = { ...timeout, cause: 'the reviewer read as signed out', count: 1 }
  return { activity: {
    at: Date.now(),
    today: { done, busyMs: 370 * 60_000, reviews: 23, failures: [timeout, signedOut], checkWaitMs: 12 * 60_000 },
    week: { codex: reviewer
      ? { done: 0, firstApproved: 0, reviewed: 69, sentBack: 31, approved: 19, failed: 13, causes: [{ ...timeout, count: 12 }, signedOut] }
      : { done: 12, firstApproved: 7, reviewed: 0, sentBack: 0, approved: 0, failed: 0, causes: [] } },
  } }
}
