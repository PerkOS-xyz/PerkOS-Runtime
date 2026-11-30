/**
 * Notices from the operating system when an agent waits for the person: an
 * approval asked on a linked computer, or here while the window is not in
 * front; and work waiting for the person on any computer of a project. A click brings the window forward,
 * to the project and the task the notice is about.
 */
import type { Context } from '@deepseek-ai/cordis'
import { app, type BrowserWindow, Notification } from 'electron'
import type { ApprovalView, CoreEvent } from '../shared/contract'
import type {} from './core/bots'
import type {} from './core/chats'
import type {} from './core/coordinator'
import type {} from './core/health'
import { closedNotice } from './core/nodes'
import { guardConsoleWrite } from './crashes'
import type {} from './core/profile'
import type {} from './core/projects'
import { listenBoard } from './core/board-queue'
import type {} from './milestones'
import { activeMergeStalls, MergeStallWatch } from './merge-stall'
import { DiskNotices, Told, waitingNotice } from './notices'
import { workReminder, type ReminderState } from '../shared/work-reminders'

/** Notices shown and not yet clicked or closed. */
const kept = new Set<Notification>()

/** One approval is announced once, however often its turn repeats it. */
const announced = new Set<string>()

function show(window: BrowserWindow, title: string, approval: ApprovalView): void {
  if (!Notification.isSupported() || announced.has(approval.id)) return
  announced.add(approval.id)
  if (announced.size > 500) announced.delete(announced.values().next().value as string)
  showNotice(window, title, approval.reason === '' ? approval.tool : `${approval.tool}: ${approval.reason}`.slice(0, 240))
}

let noticeFailed: (error: unknown) => void = () => undefined
/** Send a notice that the system refused to the journal: the console is lost in the packaged app. */
export function journalNoticeFailures(failed: (error: unknown) => void): void { noticeFailed = failed }

/** Show and log a notice, including an explicit test while Settings is focused. */
export function showNotice(window: BrowserWindow, title: string, body: string, open?: { projectId: string; taskIds: string[] } | 'devices'): void {
  if (!Notification.isSupported()) throw new Error('System notices are not supported on this computer.')
  if (window.isDestroyed()) throw new Error('The app window has closed.')
  const notice = new Notification({ title, body })
  // The system drops a notice nobody holds, and its click with it: keep it until it is clicked or closed.
  kept.add(notice)
  const release = (): void => { kept.delete(notice) }
  notice.on('click', () => {
    release()
    if (window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    if (open === 'devices') window.webContents.send('perkos:event', { type: 'link/open' } satisfies CoreEvent)
    else if (open !== undefined) window.webContents.send('perkos:event', { type: 'work/open', projectId: open.projectId, taskIds: open.taskIds })
  })
  notice.on('close', release)
  notice.on('failed', (_event, error) => {
    release()
    noticeFailed(typeof error === 'string' ? new Error(error) : error)
    guardConsoleWrite('stderr', () => console.error('[notice] Failed', { title, error }))
  })
  notice.show()
  guardConsoleWrite('stdout', () => console.info('[notice] Shown', { title, body }))
}

/** Bring a new request to the person's attention when the window is behind. */
export function notifyLinkRequests(ctx: Context, window: BrowserWindow): () => void {
  return ctx.on('link/requests', (_count, fresh) => {
    if (!fresh || window.isDestroyed() || window.isFocused() || !Notification.isSupported()) return
    showNotice(window, 'A computer asks to join', 'Review the request in Settings, Devices.', 'devices')
  })
}

/**
 * Tell the person that a link made by their PerkOS Cloud account was closed: the computer was taken out of the
 * account, or this one signed out. Said whether or not the window is in front: the link is gone from the list
 * and nothing else says why.
 * @param ctx - the core context.
 * @param window - the app's window.
 * @returns a disposer.
 */
export function notifyClosedLinks(ctx: Context, window: BrowserWindow): () => void {
  return ctx.on('nodes/closed', (name, why) => {
    if (!Notification.isSupported() || window.isDestroyed()) return
    showNotice(window, 'A link was closed', closedNotice(name, why))
  })
}

/**
 * Summarize waiting work at startup and remind by project until settled.
 * Focused windows receive the same news through the existing in-app notices.
 * @param ctx - the core context.
 * @param window - the app's window.
 * @returns a disposer.
 */
export function notifyWork(ctx: Context, window: BrowserWindow): () => void {
  const stalls = new Map<string, MergeStallWatch>()
  const shownStalls = activeMergeStalls(ctx)
  const checkStall = (projectId: string, now: number, replay = false): void => {
    const alert = stalls.get(projectId)?.current(now)
    const previous = shownStalls.get(projectId)
    if (alert === previous && (!replay || alert === undefined)) return
    if (alert === undefined) shownStalls.delete(projectId)
    else shownStalls.set(projectId, alert)
    window.webContents.send('perkos:event', {
      type: 'merge/stall', projectId, ...(alert === undefined ? {} : { alert }),
    } satisfies CoreEvent)
  }
  const clocks = new Map<string, ReminderState>()
  const commandNotices = new Told()
  const holds = new Set<string>()
  const known = new Set<string>()
  const waiting = new Map<string, ReturnType<typeof waitingNotice>>()
  // The tasks that waited at the last look, by project: a task is told at once only when it was not waiting for any reason before.
  const seen = new Map<string, Set<string>>()
  let lastBadge = -1
  const sent = new Map<string, { text: string | undefined; reason: string | undefined; announce: boolean }>()
  const send = (id: string, text: string | undefined, announce: boolean, reason: string | undefined): void => {
    const previous = sent.get(id)
    if (previous !== undefined && previous.text === text && previous.reason === reason && previous.announce === announce) return
    sent.set(id, { text, reason, announce })
    window.webContents.send('perkos:event', { type: 'work/notice', projectId: id, text, reason, announce })
  }
  const remind = (id: string, value: ReturnType<typeof waitingNotice>, startup = false): void => {
    const { notice, count, held } = value
    // A task that just stopped or conflicted is told at once, not at the next turn of the clock.
    const before = seen.get(id)
    const fresh = !startup && before !== undefined && value.items.some(item => item.commandAttempt === undefined && (item.kind === 'stopped' || item.kind === 'conflicts') && !before.has(item.id))
    seen.set(id, new Set(value.taskIds))
    const commandAttempts = value.items.flatMap(item => item.commandAttempt === undefined ? [] : [item.commandAttempt])
    const firstCommandNotice = commandAttempts.filter(attempt => commandNotices.first(attempt, false)).length > 0
    const reminder = workReminder(Date.now(), count - commandAttempts.length, clocks.get(id))
    const newHold = (held && !holds.has(id)) || fresh || firstCommandNotice
    if (held) holds.add(id)
    else holds.delete(id)
    if (reminder.state === undefined) clocks.delete(id)
    else clocks.set(id, reminder.state)
    send(id, notice === undefined ? undefined : `${notice.title}. ${notice.body}`, reminder.due || newHold, notice?.reason)
    if (notice === undefined || (!reminder.due && !newHold)) return
    if ((startup || !window.isFocused()) && Notification.isSupported()) showNotice(window, notice.title, notice.reason === undefined ? notice.body : `[${notice.reason}] ${notice.body}`, { projectId: id, taskIds: value.taskIds })
  }
  /** The total waiting on the app's icon. */
  const badge = (): void => {
    let total = shownStalls.size
    for (const value of waiting.values()) total += value.count
    if (lastBadge === total) return
    lastBadge = total
    app.setBadgeCount(total)
  }
  let pending: ReturnType<typeof setTimeout> | undefined
  const look = (startup = false, changed?: ReadonlySet<string>): void => {
    if (window.isDestroyed()) return
    const projects = ctx.projects.list()
    const prefs = ctx.profile.noticePrefs()
    const now = Date.now()
    for (const id of known) {
      if (projects.some(project => project.id === id)) continue
      stalls.delete(id)
      checkStall(id, now)
      clocks.delete(id)
      holds.delete(id)
      known.delete(id)
      waiting.delete(id)
      seen.delete(id)
      sent.delete(id)
      window.webContents.send('perkos:event', { type: 'work/notice', projectId: id, announce: false })
    }
    for (const project of projects) {
      if (changed !== undefined && !changed.has(project.id)) continue
      known.add(project.id)
      const tasks = ctx.projects.board(project.id)
      const stall = stalls.get(project.id) ?? new MergeStallWatch()
      stall.observe(tasks, now)
      stalls.set(project.id, stall)
      checkStall(project.id, now, startup)
      const value = waitingNotice({ projectId: project.id, projectName: project.name, tasks, messages: ctx.coordinator.messages(project.id), self: ctx.nodes.self().id, hub: ctx.nodes.list().length > 0, review: project.review, sparky: project.selfRepair !== false, autoRun: project.autoRun, reviewLimit: project.reviewLimit, merger: project.merger, prefs })
      if (value.notice === undefined) waiting.delete(project.id)
      else waiting.set(project.id, value)
      remind(project.id, value, startup)
    }
    badge()
  }
  const schedule = (): void => {
    if (pending !== undefined) return
    pending = setTimeout(() => { pending = undefined; look() }, 500)
  }
  const offDigest = ctx.on('task/milestone', event => {
    if (event.milestone !== 'digest' || event.digest === undefined || window.isDestroyed() || !Notification.isSupported()) return
    showNotice(window, `Today in ${event.digest.projectName}`, event.digest.text, { projectId: event.projectId, taskIds: [] })
  })
  const disks = new DiskNotices()
  const tellDisk = (): void => {
    const alerts = ctx.get?.('health')?.diskAlerts() ?? []
    const enabled = ctx.profile.noticePrefs().disk && !window.isDestroyed() && Notification.isSupported()
    for (const alert of disks.fresh(alerts, enabled)) {
      try { showNotice(window, alert.level === 'critical' ? 'Work paused for low disk space' : 'Low disk space', alert.text) }
      catch (error) { noticeFailed(error) }
    }
  }
  const offDisk = ctx.on('health/disk', tellDisk)
  const offBoard = listenBoard(ctx, 'notify', { tasks: true, reviews: true, messages: true, 'merge-requests': true }, 10_000,
    batch => look(false, new Set(batch.map(({ projectId }) => projectId))))
  const offProjects = ctx.on('projects/changed', schedule)
  const offPrefs = ctx.on('notices/prefs', () => { schedule(); tellDisk() })
  const timer = setInterval(() => {
    if (window.isDestroyed()) return
    for (const [id, value] of waiting) remind(id, value)
    const now = Date.now()
    for (const id of stalls.keys()) checkStall(id, now)
    badge()
  }, 60_000)
  const ready = (): void => { sent.clear(); look(true) }
  window.webContents.on('did-finish-load', ready)
  look(true)
  tellDisk()
  return () => {
    shownStalls.clear()
    clearInterval(timer)
    clearTimeout(pending)
    window.webContents.removeListener('did-finish-load', ready)
    offDigest()
    offDisk()
    offBoard()
    offProjects()
    offPrefs()
  }
}

/**
 * Announce approvals that wait for the person.
 * @param ctx - the core context.
 * @param window - the app's window.
 * @returns a disposer.
 */
export function notifyApprovals(ctx: Context, window: BrowserWindow): () => void {
  const asking = (event: CoreEvent): ApprovalView | undefined => (event.type === 'turn/approval' && event.approval.state === 'asking' ? event.approval : undefined)
  const offLocal = ctx.on('turn/event', event => {
    const approval = asking(event)
    if (approval === undefined || window.isDestroyed() || window.isFocused() || event.type !== 'turn/approval' || !ctx.profile.noticePrefs().approvals) return
    const agent = ctx.bots.get(event.botId)?.name ?? 'An agent'
    show(window, `${agent} asks to go further`, approval)
  })
  const offNodes = ctx.on('nodes/event', (nodeId, event) => {
    const approval = asking(event)
    if (approval === undefined || window.isDestroyed() || event.type !== 'turn/approval' || !ctx.profile.noticePrefs().approvals) return
    const { node, agent } = ctx.nodes.names(nodeId, event.botId)
    show(window, `${agent} on ${node} asks to go further`, approval)
  })
  return () => {
    offLocal()
    offNodes()
  }
}
