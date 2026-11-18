/**
 * What the operating system tells the person, decided without Electron so it
 * can be tested: work ready for review and the lead Sparky's questions, on
 * every computer of a project. The computer that links the others (the
 * person's own) tells about all of them; any other tells about its own.
 */
import type { CoordinationMessage, Project, Task } from '../shared/contract'
import { DEFAULT_NOTICE_PREFS, type NoticePrefs } from '../shared/notice-prefs'
import { noticeLine, reviewExit } from '../shared/review-exits'
import { reviewHold, reviewHoldLine } from '../shared/review-limit'
import { taskLabel } from '../shared/tasks'
import { latestSendBackReason } from '../shared/review-reasons'

export interface Notice {
  key: string
  title: string
  body: string
  projectId: string
  reason?: string
}

function sendBackReason(task: Task): string | undefined {
  if (!task.reviewNotice?.startsWith('Stopped after 3 reviewer rounds')) return undefined
  return latestSendBackReason(task)
}

/** Why a task waits for the person. */
export type WaitingKind = 'review' | 'questions' | 'stopped' | 'conflicts'

/** The current work only the person can settle, grouped into one project notice. */
export function waitingNotice(input: Omit<Parameters<typeof reviewNotices>[0], 'told' | 'seeding'> & { messages: readonly CoordinationMessage[]; autoRun?: boolean | undefined; reviewLimit?: number | undefined; prefs?: NoticePrefs | undefined }): { notice: Notice | undefined; count: number; held: boolean; taskIds: string[]; items: Array<{ id: string; kind: WaitingKind }> } {
  const prefs = input.prefs ?? DEFAULT_NOTICE_PREFS
  const mine = (task: Task): boolean => input.hub || task.ownerNode === undefined || task.ownerNode === input.self
  // Each waiting task once, by id, whatever makes it wait; the first reason found is the one told.
  const found = new Map<string, { kind: WaitingKind; reason: string }>()
  const add = (id: string, kind: WaitingKind, reason: string): void => { if (!found.has(id)) found.set(id, { kind, reason }) }
  for (const task of input.tasks) {
    if (prefs.conflicts && task.conflicts !== undefined && task.conflicts.length > 0 && mine(task)) add(task.id, 'conflicts', 'Changed on two computers')
  }
  // A stop is the lead Sparky's to decide while its escalation is open; it is the person's after that, as a question or not.
  const deciding = new Set(input.messages.filter(message => message.to === 'lead' && message.ok !== true && message.taskId !== undefined).map(message => message.taskId))
  for (const task of input.tasks) {
    if (prefs.stopped && task.dispatchState === 'failed' && task.status !== 'Done' && mine(task) && !deciding.has(task.id)) add(task.id, 'stopped', `Stopped trying: ${task.error ?? 'no reason given'}`.slice(0, 240))
  }
  const questions = input.messages.filter(message => message.to === 'person' && message.ok !== true && (input.hub || message.from === input.self))
  const reviewing = input.tasks.filter(task => task.status === 'Review' && reviewNotices({ ...input, tasks: [task], told: new Told(), seeding: false }).some(notice => !notice.body.startsWith('Merged by PerkOS Runtime')))
  const waiting = prefs.review ? reviewing : []
  for (const task of waiting) add(task.id, 'review', task.reviewNotice === undefined ? 'Ready for your review' : noticeLine(task.reviewNotice, input.sparky ?? true, task.repair).slice(0, 240))
  if (prefs.questions) {
    for (const message of questions) {
      if (message.taskId !== undefined && input.tasks.some(task => task.id === message.taskId && task.status !== 'Done')) add(message.taskId, 'questions', message.text.slice(0, 240))
    }
  }
  const ids = new Set(found.keys())
  const questionsCount = prefs.questions ? questions.filter(message => message.taskId === undefined).length : 0
  const count = ids.size + questionsCount
  const hold = reviewHold(input, input.tasks)
  const held = input.autoRun === true && hold.held && hold.inReview >= hold.limit && input.tasks.filter(task => task.status === 'Review' && task.dispatchState !== 'awaiting_merge').every(task => ids.has(task.id))
  const taskIds = [...ids]
  const items = [...found].map(([id, { kind }]) => ({ id, kind }))
  if (count === 0) return { notice: undefined, count, held: false, taskIds, items }
  const holdLine = held ? reviewHoldLine(hold) : undefined
  // One task waits: its code and the reason, and nothing else.
  const only = count === 1 && ids.size === 1 ? input.tasks.find(task => task.id === taskIds[0]) : undefined
  if (only !== undefined) {
    const reason = found.get(only.id)?.kind === 'review' ? sendBackReason(only) : undefined
    return { count, held, taskIds, items, notice: { key: `waiting:${input.projectId}`, projectId: input.projectId, title: `${taskLabel(only)} needs you in ${input.projectName}`, body: [found.get(only.id)?.reason, holdLine].filter(Boolean).join(' '), ...(reason === undefined ? {} : { reason }) } }
  }
  const summary = [ids.size > 0 ? `${ids.size} ${ids.size === 1 ? 'task waits' : 'tasks wait'} for you in ${input.projectName}` : '', questionsCount > 0 ? `${questionsCount} open ${questionsCount === 1 ? 'question' : 'questions'} for you in ${input.projectName}` : ''].filter(Boolean).join('. ')
  return { count, held, taskIds, items, notice: { key: `waiting:${input.projectId}`, projectId: input.projectId, title: summary, body: holdLine ?? 'Open the project to review the waiting work.' } }
}

/** Remembers what was told, so each thing is told once, and nothing that was already waiting when the app started. */
export class Told {
  private readonly keys = new Set<string>()
  private readonly seeded = new Set<string>()

  /** @returns whether the key is new; a key seen first while seeding is never told. */
  first(key: string, seeding: boolean): boolean {
    if (this.keys.has(key)) return false
    this.keys.add(key)
    if (this.keys.size > 2000) this.keys.delete(this.keys.values().next().value as string)
    if (seeding) this.seeded.add(key)
    return !seeding
  }

  /** Forget a key, so the same thing waiting again is told again. */
  forget(key: string): void {
    this.keys.delete(key)
  }
}

/**
 * @param input.projectName - the project.
 * @param input.tasks - its board.
 * @param input.self - this computer's id.
 * @param input.hub - this computer links others: it tells about every computer's work.
 * @param input.told - what was told before.
 * @param input.seeding - the first look after starting: nothing is told, only remembered.
 * @param input.review - who reviews in the project; with a reviewer agent, finished work is not the person's yet.
 * @param input.sparky - false when Sparky does not move stuck work in the project: every stop is then the person's.
 * @returns the notices to show now. Each names its task by code, and a stop says what to do about it.
 */
export function reviewNotices(input: { projectId: string; projectName: string; tasks: readonly Task[]; self: string; hub: boolean; told: Told; seeding: boolean; review?: Project['review']; sparky?: boolean }): Notice[] {
  const { projectId, projectName, tasks, self, hub, told, seeding, review, sparky = true } = input
  const notices: Notice[] = []
  for (const task of tasks) {
    const notice = task.reviewNotice
    if (notice?.startsWith('Merged by PerkOS Runtime')) {
      const mergedKey = `merge:${task.id}:${notice}`
      if ((hub || task.ownerNode === self) && told.first(mergedKey, seeding)) notices.push({ key: mergedKey, projectId, title: taskLabel(task), body: notice })
      continue
    }
    // A stop is news only when it is the person's to settle: what the app moves by itself is not.
    const stopped = notice !== undefined && !/^Person decided/.test(notice) && (notice.startsWith('Needs a manual merge on GitHub:') || notice.startsWith('Waiting for you:') || review === 'reviewer')
    if (stopped) {
      const exit = reviewExit(notice)
      const automaticKey = `merge:${task.id}:${notice}`
      if ((exit.kind === 'person' || (exit.kind !== 'none' && !sparky)) && (hub || task.ownerNode === self) && told.first(automaticKey, seeding)) {
        const reason = sendBackReason(task)
        notices.push({ key: automaticKey, projectId, title: `${taskLabel(task)} needs you`, body: noticeLine(notice, sparky, task.repair).slice(0, 240), ...(reason === undefined ? {} : { reason }) })
      }
      continue
    }
    // A reviewer agent reads finished work first: there is nothing for the person to do yet.
    if (review === 'reviewer') continue
    const key = `review:${task.id}`
    const ready = task.status === 'Review' && task.result !== undefined && task.dispatchState === undefined
    if (!ready) {
      told.forget(key)
      continue
    }
    if (!hub && task.ownerNode !== undefined && task.ownerNode !== self) continue
    if (!told.first(key, seeding)) continue
    const where = task.ownerNode !== undefined && task.ownerNode !== self && task.ownerName !== undefined ? ` on ${task.ownerName}` : ''
    notices.push({ key, projectId, title: `${task.agentName ?? 'An agent'}${where} finished ${taskLabel(task)}`, body: `${projectName}: ready for your review.` })
  }
  return notices
}

/** @returns notices for the lead Sparky's questions to the person that were not told yet; one about a task starts with its code. */
export function questionNotices(input: { projectId: string; projectName: string; messages: readonly CoordinationMessage[]; self: string; hub: boolean; told: Told; seeding: boolean; tasks?: ReadonlyArray<Pick<Task, 'id' | 'code'>> }): Notice[] {
  const { projectId, projectName, messages, self, hub, told, seeding, tasks = [] } = input
  return messages.flatMap(message => {
    if (message.to !== 'person' || message.ok === true) return []
    if (!hub && message.from !== self) return []
    const key = `question:${message.id}`
    if (!told.first(key, seeding)) return []
    const code = message.taskId === undefined ? undefined : tasks.find(task => task.id === message.taskId)?.code
    return [{ key, projectId, title: `Sparky needs you in ${projectName}`, body: `${code === undefined || message.text.includes(code) ? '' : `${code}: `}${message.text}`.slice(0, 240) }]
  })
}
