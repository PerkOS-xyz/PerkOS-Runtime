/**
 * Task notices and outgoing webhook delivery, independent of Electron.
 */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import type { ComputerVersion, CoordinationMessage, DiskAlert, Project, Task } from '../shared/contract'
import { DEFAULT_NOTICE_PREFS, type NoticePrefs } from '../shared/notice-prefs'
import { needsYou, waitingTasksLine } from '../shared/needs-you'
import { isWorkRetryNotice, noticeLine, personApprovalLine, repairsToday, reviewExit } from '../shared/review-exits'
import { reviewHold, reviewHoldLine } from '../shared/review-limit'
import { taskLabel } from '../shared/tasks'
import { latestSendBackReason } from '../shared/review-reasons'
import type { CoordinationMessageView } from './core/coordinator'
import { field } from './core/json'
import { journalSummary } from './core/log'
import type {} from './core/nodes'
import type {} from './core/health'
import type {} from './core/profile'
import type {} from './core/projects'
import { listenBoard } from './core/board-queue'
import { readJson, writeJson } from './core/store'
import { taskStop } from './core/task-stop'

export interface Notice {
  key: string
  title: string
  body: string
  projectId: string
  reason?: string
}

export function updateNotice(computer: ComputerVersion): string | undefined {
  if (!computer.keepLatest || !computer.updatingTo || computer.updateWaitReason === 'installing') return undefined
  return computer.updateWaitReason === 'ready' ? 'An update is ready to install.' : 'An update is waiting.'
}

export function parseNoticeWebhookUrl(value: unknown): string | null {
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null
  const url = typeof value === 'string' && /^https:\/\//i.test(value.trim()) ? URL.parse(value.trim()) : null
  if (url === null || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Enter an HTTPS webhook URL without a username, password or fragment.')
  }
  return url.href
}

export function noticeWebhookUrl(dataDir: string): string | null {
  return parseNoticeWebhookUrl(field(readJson(join(dataDir, 'notice-webhook.json'), {}), 'url') ?? null)
}

export function saveNoticeWebhookUrl(dataDir: string, url: string | null): void {
  writeJson(join(dataDir, 'notice-webhook.json'), { url })
}

/** Send webhooks for new task stops and disk warnings, even with no window open. */
export function watchNoticeWebhook(ctx: Context, dataDir: string): void {
  const self = ctx.nodes.self()
  const stopped = new Map<string, Map<string, string>>()
  const disks = new DiskNotices()
  const lifetime = new AbortController()
  let url = noticeWebhookUrl(dataDir)

  const post = async (destination: string, payload: { cause: string; action: string } & ({ taskCode: string } | { nodeId: string; level: DiskAlert['level'] }), task?: Task): Promise<void> => {
    let failure = task === undefined ? 'Could not deliver the disk notice.' : 'Could not deliver the task notice.'
    try {
      const response = await fetch(destination, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ ...payload, cause: journalSummary(payload.cause.replace(/\s+/g, ' ').trim()) }),
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
      })
      await response.body?.cancel()
      if (response.ok) return
      failure = `The notice webhook returned HTTP ${response.status}.`
    } catch { /* Transport errors can contain the destination URL. */ }
    if (!lifetime.signal.aborted) ctx.get('log')?.error('app.notify', 'notice webhook', new Error(failure), {
      expected: true, ...(task === undefined ? {} : { projectId: task.projectId, taskId: task.id, taskCode: task.code ?? task.id }),
    })
  }

  const look = (project: Project, tasks: readonly Task[], seed = false): void => {
    if (url === null) return
    const items = new Map(needsYou(project, tasks, ctx.coordinator.messages(project.id)).map(item => [item.taskId, item]))
    const previous = stopped.get(project.id)
    const current = new Map<string, string>()
    stopped.set(project.id, current)
    for (const task of tasks) {
      if (task.status === 'Done') continue
      const item = items.get(task.id)
      const state = task.dispatchState
      const dispatchStop = state === 'failed' || state === 'held'
      const mergeState = task.mergeRequest?.state
      const mergeWait = mergeState === 'ready' || mergeState === 'blocked' || mergeState === 'dismissed'
      const waitingForAgentReview = task.status === 'Review' && project.review === 'reviewer' && task.reviewNotice === undefined && !mergeWait
        && !task.conflicts?.length && item?.questionId === undefined
      if (!dispatchStop) {
        if (task.status === 'In progress' || state === 'working' || state === 'queued' || state === 'after_update') continue
        if ((item === undefined || waitingForAgentReview) && taskStop(task, self.version ?? 'unknown') === undefined) continue
      }
      const key = dispatchStop ? `${state}:${task.commandBlockId ?? task.attempt?.runId ?? ''}` : 'person'
      current.set(task.id, key)
      const before = previous?.get(task.id)
      // A question or a change to the wording can follow a stop that was already sent.
      if (seed || (task.ownerNode ?? task.createdOn) !== self.id || before === key || (before !== undefined && key === 'person')) continue
      const cause = dispatchStop ? task.error || task.reviewNotice || task.waitNotice || (state === 'failed' ? 'Dispatch failed' : 'Task held')
        : item?.reason ?? task.reviewNotice ?? 'Review stopped'
      const action = dispatchStop ? 'Open the task in PerkOS to resolve the stop.'
        : item?.questionId !== undefined ? 'Answer the task’s question in PerkOS.'
        : item?.action === 'open-pull-request' ? 'Open the pull request on GitHub.'
        : mergeState === 'ready' ? 'Open the task in PerkOS to merge it.'
        : mergeWait || task.conflicts?.length ? 'Open the task in PerkOS to resolve the stop.'
        : 'Review the task in PerkOS.'
      void post(url, { taskCode: task.code ?? task.id, cause, action }, task)
    }
  }
  const seed = (): void => {
    if (url !== null) for (const project of ctx.projects.list()) look(project, ctx.projects.board(project.id), true)
  }
  const tellDisk = (alerts: readonly DiskAlert[]): void => {
    if (url === null) return
    for (const { nodeId, level, text } of disks.fresh(alerts, ctx.profile.noticePrefs().disk)) {
      void post(url, { nodeId, level, cause: text, action: 'Open Activity, then Health to see what can be cleaned. Free space on the affected computer.' })
    }
  }
  seed()
  ctx.effect(() => {
    const offDisk = ctx.on('health/disk', tellDisk)
    tellDisk(ctx.get('health')?.diskAlerts() ?? [])
    const offBoard = listenBoard(ctx, 'notices', { tasks: true, reviews: true, messages: true, 'merge-requests': true }, 10_000, batch => {
      if (url === null) return
      for (const { projectId } of batch) {
        const project = ctx.projects.project(projectId)
        if (project !== undefined) look(project, ctx.projects.board(projectId))
      }
    })
    const offProjects = ctx.on('projects/changed', projects => {
      for (const id of stopped.keys()) if (!projects.some(project => project.id === id)) stopped.delete(id)
    })
    const offPrefs = ctx.on('notices/prefs', () => {
      const previous = url
      url = noticeWebhookUrl(dataDir)
      if (url === null) {
        stopped.clear()
        disks.fresh([], false)
      } else {
        if (previous === null) seed()
        tellDisk(ctx.get('health')?.diskAlerts() ?? [])
      }
    })
    return () => { offBoard(); offProjects(); offPrefs(); offDisk(); lifetime.abort() }
  })
}

function sendBackReason(task: Task): string | undefined {
  if (!/^Stopped after \d+ reviewer rounds/.test(task.reviewNotice ?? '')) return undefined
  return latestSendBackReason(task)
}

/** Why a task waits for the person. */
export type WaitingKind = 'review' | 'questions' | 'stopped' | 'conflicts'

/** The current work only the person can settle, grouped into one project notice. */
export function waitingNotice(input: Omit<Parameters<typeof reviewNotices>[0], 'told' | 'seeding'> & { messages: readonly CoordinationMessageView[]; autoRun?: boolean | undefined; reviewLimit?: number | undefined; merger?: Project['merger'] | undefined; prefs?: NoticePrefs | undefined }): { notice: Notice | undefined; count: number; held: boolean; taskIds: string[]; items: Array<{ id: string; kind: WaitingKind; commandAttempt?: string }> } {
  const prefs = input.prefs ?? DEFAULT_NOTICE_PREFS
  const now = Date.now()
  // A message without a deadline field still uses its original routing.
  const deciding = new Set(input.messages.filter(message => message.to === 'lead' && message.ok !== true
    && (message.leadDeadline === undefined || (message.leadDeadline !== null && message.leadDeadline > now))).map(message => message.taskId))
  const byId = new Map(input.tasks.map(task => [task.id, task]))
  const texts = new Map(input.messages.map(message => [message.id, message.text.replace(/\s+/g, ' ').trim().slice(0, 160)]))
  // Each waiting task once, by id, whatever makes it wait.
  const found = new Map<string, { kind: WaitingKind; reason: string; waitingTasks: number }>()
  let questionsCount = 0
  const selfRepair = input.review !== 'person' && input.sparky !== false
  for (const item of needsYou({ id: input.projectId, selfRepair, ...(input.merger === undefined ? {} : { merger: input.merger }) }, input.tasks, input.messages, { owner: input.hub ? undefined : input.self, includeHeld: true })) {
    if (item.taskId === undefined) { if (prefs.questions) questionsCount++; continue }
    const task = byId.get(item.taskId)
    const question = item.questionId === undefined ? undefined : texts.get(item.questionId)
    const suffix = item.waitingTasks === undefined ? '' : ` · ${waitingTasksLine(item.waitingTasks)}`
    const fromQuestion = question !== undefined && question.slice(0, 160 - suffix.length) + suffix === item.reason
    const kind: WaitingKind = task?.conflicts?.length ? 'conflicts' : task?.dispatchState === 'failed' || task?.dispatchState === 'held' ? 'stopped' : fromQuestion ? 'questions' : 'review'
    if (!prefs[kind]) continue
    if (kind === 'stopped' && deciding.has(item.taskId)) continue
    found.set(item.taskId, { kind, reason: item.reason, waitingTasks: item.waitingTasks ?? 0 })
  }
  const ids = new Set(found.keys())
  const count = ids.size + questionsCount
  const hold = reviewHold(input, input.tasks)
  const held = input.autoRun === true && hold.held && (hold.inReview >= hold.limit || hold.waitingForPerson >= hold.personLimit) && input.tasks.filter(task => task.status === 'Review' && task.dispatchState !== 'awaiting_merge').every(task => ids.has(task.id))
  const taskIds = [...ids]
  const items = [...found].map(([id, { kind }]) => {
    const attempt = byId.get(id)?.commandBlockId
    return { id, kind, ...(kind === 'stopped' && attempt !== undefined ? { commandAttempt: attempt } : {}) }
  })
  if (count === 0) return { notice: undefined, count, held: false, taskIds, items }
  const holdLine = held ? reviewHoldLine(hold) : undefined
  // One task waits: its code and the reason, and nothing else.
  const only = count === 1 && ids.size === 1 ? input.tasks.find(task => task.id === taskIds[0]) : undefined
  if (only !== undefined) {
    const reason = found.get(only.id)?.kind === 'review' ? sendBackReason(only) : undefined
    return { count, held, taskIds, items, notice: { key: `waiting:${input.projectId}`, projectId: input.projectId, title: `${taskLabel(only)} has an alert in ${input.projectName}`, body: [found.get(only.id)?.reason, holdLine].filter(Boolean).join(' '), ...(reason === undefined ? {} : { reason }) } }
  }
  const summary = [ids.size > 0 ? `${ids.size} ${ids.size === 1 ? 'task has an alert' : 'tasks have alerts'} in ${input.projectName}` : '', questionsCount > 0 ? `${questionsCount} open ${questionsCount === 1 ? 'question' : 'questions'} for you in ${input.projectName}` : ''].filter(Boolean).join('. ')
  const blockers = [...found].flatMap(([id, { waitingTasks }]) => {
    const task = byId.get(id)
    return waitingTasks > 0 && task !== undefined ? [`${taskLabel(task)} · ${waitingTasksLine(waitingTasks)}.`] : []
  })
  const commandBlockers = [...new Set(items.flatMap(item => item.commandAttempt === undefined ? [] : [byId.get(item.id)?.error]).filter(Boolean))]
  return { count, held, taskIds, items, notice: { key: `waiting:${input.projectId}`, projectId: input.projectId, title: summary, body: [...blockers, ...commandBlockers, holdLine].filter(Boolean).join(' ') || 'Open the project to see the alerts.' } }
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

/** One system notice per low-space episode, with another when starts are paused. */
export class DiskNotices {
  private readonly told = new Map<string, DiskAlert['level']>()

  fresh(alerts: readonly DiskAlert[], enabled: boolean): DiskAlert[] {
    for (const id of this.told.keys()) if (!alerts.some(alert => alert.nodeId === id)) this.told.delete(id)
    if (!enabled) return []
    return alerts.filter(alert => {
      const before = this.told.get(alert.nodeId)
      this.told.set(alert.nodeId, alert.level)
      return before === undefined || (before === 'warning' && alert.level === 'critical')
    })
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
  const today = repairsToday(tasks, Date.now())
  const notices: Notice[] = []
  for (const task of tasks) {
    const notice = task.reviewNotice
    if (isWorkRetryNotice(notice) || personApprovalLine(task) !== undefined) continue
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
        notices.push({ key: automaticKey, projectId, title: `${taskLabel(task)} needs you`, body: noticeLine(notice, sparky, task.repair, undefined, today).slice(0, 240), ...(reason === undefined ? {} : { reason }) })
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

/** @returns notices for new questions to the person; one about a task starts with its code. */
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
