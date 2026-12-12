/**
 * How a board is doing, in a few numbers anyone can read: how much is done, how long a task takes from the moment
 * it is added until it is Done, and how its reviews went. Counted from the board itself, so every computer of the
 * project shows the same.
 */
import type { ProjectHome, ProjectProgress, Task } from './contract'

export interface BoardStats {
  tasks: number
  done: number
  /** The time half of the finished tasks took or less, from added to Done, in milliseconds; none while nothing is done. */
  typical?: number
  /** Finished tasks approved without the reviewer sending them back once. */
  firstTime: number
  /** Finished tasks that had a review at all. */
  reviewed: number
  reviews: { approved: number; sentBack: number; askedYou: number; failed: number }
}

type StatTask = Pick<Task, 'status' | 'createdAt' | 'updatedAt'> & Partial<Pick<Task, 'reviews' | 'mergeRequest' | 'proof' | 'reviewedAt'>>

/** When a finished task got to Done: its merge, or else its approval, or else the last thing written on it. */
function doneAt(task: StatTask): number {
  return task.mergeRequest?.mergedAt
    ?? task.proof?.find(line => line.status === 'passed' && /^Merged\b/.test(line.label))?.at
    ?? task.reviewedAt
    ?? task.updatedAt
}

/**
 * @param tasks - the tasks of the cycle the board shows.
 * @returns the numbers of the cycle.
 */
export function boardStats(tasks: readonly StatTask[]): BoardStats {
  const finished = tasks.filter(task => task.status === 'Done')
  const took = finished.map(task => doneAt(task) - task.createdAt).filter(ms => ms > 0).sort((a, b) => a - b)
  const reviews = tasks.flatMap(task => task.reviews ?? [])
  const count = (state: string): number => reviews.filter(review => review.state === state).length
  const reviewedDone = finished.filter(task => (task.reviews ?? []).some(review => review.state === 'approved'))
  return {
    tasks: tasks.length,
    done: finished.length,
    ...(took.length === 0 ? {} : { typical: took[Math.floor((took.length - 1) / 2)]! }),
    firstTime: reviewedDone.filter(task => !(task.reviews ?? []).some(review => review.state === 'sent back')).length,
    reviewed: reviewedDone.length,
    reviews: { approved: count('approved'), sentBack: count('sent back'), askedYou: count('asked the person'), failed: count('failed') },
  }
}

/** @returns a length of time as a person says it: "40 min", "3 h 20 min", "2 days". */
export function took(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
  return `${Math.round(hours / 24)} days`
}

/** @returns the numbers as the lines Project settings shows, each a full sentence. */
export function statLines(stats: BoardStats): string[] {
  if (stats.tasks === 0) return ['No tasks in this cycle yet.']
  const { reviews } = stats
  const total = reviews.approved + reviews.sentBack + reviews.askedYou + reviews.failed
  const parts = [
    `${reviews.approved} approved`, `${reviews.sentBack} sent back`,
    ...(reviews.askedYou === 0 ? [] : [`${reviews.askedYou} asked you to look`]),
    ...(reviews.failed === 0 ? [] : [`${reviews.failed} could not finish`]),
  ]
  return [
    `${stats.done} of ${stats.tasks} ${stats.tasks === 1 ? 'task is' : 'tasks are'} Done.`,
    ...(stats.typical === undefined ? [] : [`Half of the finished tasks took ${took(stats.typical)} or less from added to Done.`]),
    ...(stats.reviewed === 0 ? [] : [`${stats.firstTime} of ${stats.reviewed} reviewed tasks ${stats.firstTime === 1 ? 'was' : 'were'} approved on the first review.`]),
    ...(total === 0 ? [] : [`${total} ${total === 1 ? 'review' : 'reviews'}: ${parts.join(', ')}.`]),
  ]
}

/** Tasks that entered Done on the current local calendar day. */
export function doneToday(tasks: readonly Pick<Task, 'status' | 'statusAt'>[], now = Date.now()): number {
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  return tasks.filter(task => task.status === 'Done' && task.statusAt !== undefined && task.statusAt >= midnight && task.statusAt <= now).length
}

export function homeTaskTotals(tasks: readonly Task[], repository: boolean, now = Date.now()) {
  let done = 0
  let review = 0
  const pullRequests = new Set<string>()
  for (const task of tasks) {
    if (task.status === 'Done') {
      done++
      continue
    }
    if (task.status === 'Review') review++
    const pr = task.pr ?? task.mergeRequest?.pr
    if (repository && pr) pullRequests.add(pr)
  }
  return { total: tasks.length, done, review, doneToday: doneToday(tasks, now), pullRequests: pullRequests.size }
}

export function homeBuildingTasks(tasks: readonly Task[], running: ReadonlySet<string>, agents: ReadonlyMap<string, string>,
  localNode: string | undefined): NonNullable<ProjectProgress['building']> {
  return tasks.filter(task => task.status !== 'Review' && task.status !== 'Done'
    && (running.has(task.id) || task.dispatchState === 'working' || task.dispatchState === 'queued')).map(task => {
    const ownerNode = task.ownerNode ?? task.createdOn ?? localNode
    const agentName = task.agentName ?? agents.get(task.agentId ?? '')
    return {
      id: task.id, name: task.name,
      ...(task.code === undefined ? {} : { code: task.code }),
      ...(ownerNode === undefined ? {} : { ownerNode }),
      ...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
      ...(agentName === undefined ? {} : { agentName }),
    }
  })
}

export function homeBoardDetails(tasks: readonly Task[], repository: boolean, now = Date.now()): Pick<ProjectHome, 'problems' | 'merges' | 'mergedToday'> {
  const problems = { failed: 0, sentBack: 0, mergeBlocked: 0 }
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const mergedToday = new Set<string>()
  let merges = 0
  for (const task of tasks) {
    if (task.status !== 'Done') {
      const latest = task.reviews?.at(-1)
      if (repository && task.mergeRequest?.state === 'blocked') problems.mergeBlocked++
      else if (task.dispatchState === 'failed' || latest?.state === 'failed') problems.failed++
      else if (latest?.state === 'sent back') problems.sentBack++
    }
    const merged = task.mergeRequest?.state === 'merged'
    if (merged && repository) merges++
    const proof = task.proof?.find(line => line.status === 'passed' && line.label === 'Merged')
    if (!merged && proof === undefined) continue
    const at = task.mergeRequest?.mergedAt ?? proof?.at ?? task.statusAt ?? task.updatedAt
    if (at >= midnight && at <= now) mergedToday.add(task.mergeRequest?.pr || task.pr || task.id)
  }
  return { problems, merges, mergedToday: mergedToday.size }
}
