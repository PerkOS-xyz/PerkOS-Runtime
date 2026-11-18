import type { ActivityStats, AgentWeek, ReviewFailure } from '../../../shared/activity-stats'

const MINUTE = 60_000

export function activityRange(now: number) {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  return { from: now - 7 * 24 * 60 * MINUTE, todayFrom: midnight.getTime(), to: now }
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE)
  const hours = Math.floor(minutes / 60)
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`
}

export function formatToday(stats: ActivityStats | undefined, offline: boolean, now: number) {
  const today = stats?.today
  const time = stats === undefined ? undefined : new Date(stats.at)
  return {
    done: `${today?.done ?? '?'} Done`,
    rest: `agents busy ${today?.busyMs === undefined ? '?' : duration(today.busyMs)} · ${today?.reviews ?? '?'} ${today?.reviews === 1 ? 'review' : 'reviews'}`,
    asOf: offline && time !== undefined
      ? `as of ${time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}${time.getTime() < activityRange(now).todayFrom ? ` on ${time.toLocaleDateString()}` : ''}`
      : undefined,
  }
}

export function formatFailures(failures: readonly ReviewFailure[]) {
  const causes = failures.filter(item => item.count > 0).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause))
  if (causes.length === 0) return undefined
  const count = causes.reduce((sum, item) => sum + item.count, 0)
  return {
    heading: `${count} ${count === 1 ? 'review' : 'reviews'} failed`,
    causes: causes.map(item => {
      const { cause, agentId, taskId, projectId } = item
      if (cause === 'the reviewer read as signed out') return { ...item, label: 'runtime not signed in', fix: { kind: 'settings' as const } }
      if (/timed out|ran out of time/.test(cause)) return { ...item, label: 'timed out', fix: { kind: 'agent' as const, agentId } }
      if (cause === "the reviewer's runtime was not available") return { ...item, label: 'runtime not available', fix: { kind: 'agent' as const, agentId } }
      if (/diff.*too large/.test(cause)) return { ...item, label: 'diff too large', fix: { kind: 'task' as const, taskId, projectId } }
      return { ...item, label: cause, fix: undefined }
    }),
  }
}

export type FailureFix = NonNullable<NonNullable<ReturnType<typeof formatFailures>>['causes'][number]['fix']>

export function formatCheckWait(ms: number | undefined): string | undefined {
  return ms !== undefined && ms > 10 * MINUTE ? `Checks waited ${duration(ms)} behind other checks` : undefined
}

export function formatAgentWeek(week: AgentWeek | undefined, reviewer: boolean) {
  if (week === undefined) return undefined
  if (reviewer || week.reviewed > 0 || week.failed > 0) {
    const failures = formatFailures(week.causes)
    return {
      text: `Reviewed ${week.reviewed} · sent back ${week.sentBack} · approved ${week.approved}`,
      failed: `failed ${week.failed}`,
      tooltip: failures?.causes.map(({ label, count }) => `${label} ${count}`).join(', '),
    }
  }
  return { done: `${week.done} Done this week`, text: `${week.firstApproved} approved first time` }
}
