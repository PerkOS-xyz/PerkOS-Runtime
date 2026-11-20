import type { StatReview, StatStep } from './stats'

export interface ReviewFailure {
  cause: string
  count: number
  agentId: string
  taskId: string
  projectId: string
}

export interface AgentWeek {
  done: number
  firstApproved: number
  reviewed: number
  sentBack: number
  approved: number
  failed: number
  causes: ReviewFailure[]
}

export interface ActivityStats {
  at: number
  today: {
    done: number
    busyMs?: number
    reviews: number
    failures: ReviewFailure[]
    checkWaitMs?: number
  }
  week: Record<string, AgentWeek>
}

export interface ActivityTask {
  id: string
  ownerNode?: string
  agentId?: string
  status: string
  statusAt?: number
}

export type ActivityReview = Pick<StatReview, 'id' | 'agentId' | 'nodeId' | 'taskId' | 'projectId' | 'state' | 'createdAt' | 'finishedAt' | 'startedAt'>
  & { cause?: string }

export function activityStats(
  nodeId: string, range: { from: number; todayFrom: number; to: number },
  tasks: readonly ActivityTask[], steps: readonly StatStep[], reviews: readonly ActivityReview[], journalReadable: boolean,
): ActivityStats {
  const { from, todayFrom, to } = range
  const inside = (at: number, start: number): boolean => at >= start && at <= to
  const done = new Map<string, { at: number; agentId: string | undefined }>()
  const owned = new Set<string>()
  for (const task of tasks) {
    if (task.ownerNode !== nodeId) continue
    owned.add(task.id)
    if (task.status === 'Done' && task.statusAt !== undefined && inside(task.statusAt, from)) {
      done.set(task.id, { at: task.statusAt, agentId: task.agentId })
    }
  }

  const week: ActivityStats['week'] = Object.create(null)
  const agent = (id: string): AgentWeek => week[id] ??= { done: 0, firstApproved: 0, reviewed: 0, sentBack: 0, approved: 0, failed: 0, causes: [] }
  const reviewStarts = new Map<string, number>()
  let busyMs = 0
  let checkWaitMs = 0
  for (const step of [...steps].sort((a, b) => a.at - b.at)) {
    if (step.at > to) break
    const { reviewId } = step
    if (reviewId !== undefined) {
      if (step.step === 'review.started') reviewStarts.set(reviewId, step.at)
      else {
        const start = reviewStarts.get(reviewId)
        if (start !== undefined && inside(step.at, todayFrom)) busyMs += step.at - Math.max(start, todayFrom)
        reviewStarts.delete(reviewId)
      }
    }
    if (step.agentId !== undefined && inside(step.at, from) && (step.step === 'task.started' || step.step === 'review.started')) agent(step.agentId)
    if (!inside(step.at, from)) continue
    if (step.step === 'task.done' && owned.has(step.taskId) && (done.get(step.taskId)?.at ?? -Infinity) < step.at) {
      done.set(step.taskId, { at: step.at, agentId: step.agentId })
    }
    if (!inside(step.at, todayFrom)) continue
    if (step.step === 'task.run_finished') {
      busyMs += Math.min(step.ms ?? 0, step.at - todayFrom)
    }
    if (step.step === 'check.started' || step.step === 'check.abandoned') checkWaitMs += Math.min(step.ms ?? 0, step.at - todayFrom)
  }

  const verdict = (review: ActivityReview): boolean => review.state === 'approved' || review.state === 'sent back' || review.state === 'asked the person'
  const at = (review: ActivityReview): number => review.finishedAt ?? review.createdAt
  const first = new Map<string, ActivityReview>()
  const failures = new Map<string, ReviewFailure>()
  const agentFailures = new Map<string, Map<string, ReviewFailure>>()
  const taskCauses = new Set<string>()
  let reviewed = 0
  const countCause = (groups: Map<string, ReviewFailure>, cause: string, review: ActivityReview): void => {
    const previous = groups.get(cause)
    groups.set(cause, { cause, count: (previous?.count ?? 0) + 1, agentId: review.agentId, taskId: review.taskId, projectId: review.projectId })
  }
  const unique = new Map(reviews.map(review => [review.id, review]))
  for (const review of [...unique.values()].sort((a, b) => at(a) - at(b))) {
    if (verdict(review) && !first.has(review.taskId)) first.set(review.taskId, review)
    if (review.nodeId !== nodeId || !inside(at(review), from)) continue
    if (verdict(review)) {
      const stats = agent(review.agentId)
      stats.reviewed += 1
      if (review.state === 'sent back') stats.sentBack += 1
      if (review.state === 'approved') stats.approved += 1
      if (inside(at(review), todayFrom)) reviewed += 1
    }
    if (review.state === 'reviewing' && review.startedAt !== undefined) agent(review.agentId)
    if (review.state === 'failed') {
      const stats = agent(review.agentId)
      stats.reviewed += 1
      stats.failed += 1
      if (inside(at(review), todayFrom)) reviewed += 1
      const cause = review.cause ?? 'unknown review failure'
      const groups = agentFailures.get(review.agentId) ?? new Map<string, ReviewFailure>()
      agentFailures.set(review.agentId, groups)
      countCause(groups, cause, review)
      const key = JSON.stringify([review.taskId, cause])
      if (inside(at(review), todayFrom) && !taskCauses.has(key)) {
        taskCauses.add(key)
        countCause(failures, cause, review)
      }
    }
  }
  for (const [id, groups] of agentFailures) agent(id).causes = [...groups.values()]
  for (const [id, task] of done) if (task.agentId !== undefined) {
    const stats = agent(task.agentId)
    stats.done += 1
    if (first.get(id)?.state === 'approved') stats.firstApproved += 1
  }
  return {
    at: to,
    today: {
      done: [...done.values()].filter(task => inside(task.at, todayFrom)).length,
      reviews: reviewed,
      failures: [...failures.values()],
      ...(journalReadable ? { busyMs, checkWaitMs } : {}),
    },
    week,
  }
}
