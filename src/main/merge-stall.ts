import type { Context } from '@deepseek-ai/cordis'
import type { MergeStall, Task } from '../shared/contract'
import { wasMerged } from '../shared/leftover'
import { mergeTurnCardNotice, mergeTurnWaitNotice } from '../shared/merges'
import { isMergeTurnWaiting, MERGE_TURN_COOLING, MERGE_TURN_TIMED_OUT, MERGE_TURN_WAIT_MINUTES } from '../shared/review-exits'

const WAIT_MS = 30 * 60_000
const REMINDER_MS = 60 * 60_000

type StallListener = (projectId: string, alert: MergeStall | undefined, previous: MergeStall | undefined) => void

class ActiveMergeStalls extends Map<string, MergeStall> {
  private readonly listeners = new Set<StallListener>()

  listen(listener: StallListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  override set(projectId: string, alert: MergeStall): this {
    const previous = this.get(projectId)
    super.set(projectId, alert)
    if (alert.at !== previous?.at) {
      for (const listener of this.listeners) listener(projectId, alert, previous)
    }
    return this
  }

  override delete(projectId: string): boolean {
    const previous = this.get(projectId)
    const deleted = super.delete(projectId)
    if (deleted) {
      for (const listener of this.listeners) listener(projectId, undefined, previous)
    }
    return deleted
  }
}

const activeByContext = new WeakMap<Context, ActiveMergeStalls>()

/** Share the window notifier's active alerts and their changes in this runtime. */
export function activeMergeStalls(ctx: Context): ActiveMergeStalls {
  const root = ctx.root ?? ctx
  let active = activeByContext.get(root)
  if (active === undefined) {
    active = new ActiveMergeStalls()
    activeByContext.set(root, active)
  }
  return active
}

function mergedAt(task: Task): number | undefined {
  return task.mergeRequest?.mergedAt
    ?? task.proof?.findLast(line => line.status === 'passed' && /^Merged\b/.test(line.label))?.at
    ?? (task.mergeRequest?.state === 'merged' || wasMerged(task) ? task.statusAt ?? task.updatedAt : undefined)
}

function stamp(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
}

/** Observes the existing shared board, including waits recorded by older mergers. */
export class MergeStallWatch {
  private lastMerge: number | undefined
  private waits = new Map<string, { head: string; since: number }>()
  private holder: string | undefined
  private holderExpiresAt: number | undefined
  private alert: MergeStall | undefined
  private announcedAt: number | undefined

  observe(tasks: readonly Task[], now: number): void {
    const previousMerge = this.lastMerge
    const waits = new Map<string, { head: string; since: number }>()
    this.holder = undefined
    this.holderExpiresAt = undefined
    let liveHolder: Task | undefined
    for (const task of tasks) {
      const at = mergedAt(task)
      if (at !== undefined) {
        this.lastMerge = Math.max(this.lastMerge ?? -Infinity, at)
        continue
      }
      if (task.mergeTurn && task.mergeTurn.expiresAt > now) {
        if (!liveHolder?.mergeTurn || task.mergeTurn.startedAt > liveHolder.mergeTurn.startedAt) liveHolder = task
        continue
      }
      if (task.status !== 'Review' || task.conflicts?.length) continue
      const head = task.approvedHead
      if (!head || (task.dispatchState !== 'awaiting_merge' && task.approvalBy !== 'reviewer' && task.reviewedAt === undefined)) continue
      const card = task.mergeRequest
      const matchingCard = card?.head === head && card.pr === task.pr ? card : undefined
      if (matchingCard && ['ready', 'blocked', 'dismissed', 'merged'].includes(matchingCard.state)) continue
      const notice = matchingCard === undefined ? task.reviewNotice : mergeTurnCardNotice(matchingCard)
      const timedOut = notice === MERGE_TURN_TIMED_OUT
      const waiting = isMergeTurnWaiting(notice) || timedOut
      const prior = this.waits.get(task.id)
      const sameApproval = prior?.head === head
      // Starting a retry briefly removes the turn reason from a merger card.
      const startingRetry = sameApproval && matchingCard?.state === 'merging' && matchingCard.reason === ''
        && !/^(?:Running merge checks|Waiting for checks on )/.test(task.reviewNotice ?? '')
      const approvedAt = task.mergeApproval?.at ?? task.reviewedAt
      if (!waiting && !startingRetry && (task.dispatchState !== 'awaiting_merge' || approvedAt === undefined
        || /^(?:Waiting for you:|Needs a manual merge|Merge checks (?:failed|keep failing|take longer)|Nothing to merge)/.test(task.reviewNotice ?? ''))) continue
      const elapsed = notice?.match(/ for (?:(\d+)m )?(\d+)s \(/)
      const savedWait = task.mergeTurnWait
      const wait = savedWait && (notice === mergeTurnWaitNotice(savedWait.holder) || notice === MERGE_TURN_COOLING) ? savedWait : undefined
      const attemptSince = wait?.since ?? (elapsed ? now - (Number(elapsed[1] ?? 0) * 60 + Number(elapsed[2])) * 1_000
        : timedOut ? (matchingCard?.blockedAt ?? task.updatedAt) - MERGE_TURN_WAIT_MINUTES * 60_000 : now)
      const since = sameApproval ? prior.since : Math.min(now, approvedAt ?? attemptSince)
      waits.set(task.id, { head, since })
      this.holder ??= wait?.holder ?? notice?.match(/\(held by (.+?)(?: for (?:(?:\d+)m )?\d+s)?\)\.$/)?.[1]
    }
    if (liveHolder?.mergeTurn) {
      this.holder = `${liveHolder.code ?? liveHolder.name} holds the merge turn on ${liveHolder.mergeTurn.computer}.`
      this.holderExpiresAt = liveHolder.mergeTurn.expiresAt
    } else if (this.holder !== undefined) {
      this.holder = `${this.holder} holds the merge turn.`
    }
    this.waits = waits
    if (this.lastMerge !== previousMerge) {
      this.alert = undefined
      this.announcedAt = undefined
    }
  }

  current(now: number): MergeStall | undefined {
    let since = Infinity
    for (const wait of this.waits.values()) since = Math.min(since, wait.since)
    if (now - Math.max(since, this.lastMerge ?? -Infinity) <= WAIT_MS) {
      this.alert = undefined
      return undefined
    }
    const count = this.waits.size
    const lastMerge = this.lastMerge === undefined ? 'No merge recorded.' : `Last merge at ${stamp(this.lastMerge)}.`
    const holder = (this.holderExpiresAt === undefined || this.holderExpiresAt > now ? this.holder : undefined) ?? 'The merge turn cannot be read.'
    const text = `${count} approved ${count === 1 ? 'task has' : 'tasks have'} been waiting for the merge turn since ${stamp(since)}. ${lastMerge} ${holder}`
    if (this.announcedAt !== undefined && now - this.announcedAt < REMINDER_MS) {
      if (this.alert && this.alert.text !== text) this.alert = { ...this.alert, since, text }
      return this.alert
    }
    this.announcedAt = now
    return this.alert = { since, at: now, text }
  }
}

export function mergeStallForBoard(tasks: readonly Task[], now: number): MergeStall | undefined {
  const watch = new MergeStallWatch()
  watch.observe(tasks, now)
  return watch.current(now)
}
