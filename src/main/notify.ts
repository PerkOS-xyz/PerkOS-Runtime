/**
 * Notices from the operating system when an agent waits for the person: an
 * approval asked on a linked computer, or here while the window is not in
 * front; and work ready for review or a question from the lead Sparky, on
 * any computer of a project. A click brings the window forward.
 */
import type { Context } from '@deepseek-ai/cordis'
import { type BrowserWindow, Notification } from 'electron'
import type { ApprovalView, CoreEvent } from '../shared/contract'
import type {} from './core/bots'
import type {} from './core/chats'
import type {} from './core/coordinator'
import { closedNotice } from './core/nodes'
import type {} from './core/projects'
import { waitingNotice } from './notices'
import { workReminder, type ReminderState } from '../shared/work-reminders'

/** One approval is announced once, however often its turn repeats it. */
const announced = new Set<string>()

function show(window: BrowserWindow, title: string, approval: ApprovalView): void {
  if (!Notification.isSupported() || announced.has(approval.id)) return
  announced.add(approval.id)
  if (announced.size > 500) announced.delete(announced.values().next().value as string)
  showNotice(window, title, approval.reason === '' ? approval.tool : `${approval.tool}: ${approval.reason}`.slice(0, 240))
}

/** Show and log a notice, including an explicit test while Settings is focused. */
export function showNotice(window: BrowserWindow, title: string, body: string): void {
  if (!Notification.isSupported()) throw new Error('System notices are not supported on this computer.')
  if (window.isDestroyed()) throw new Error('The app window has closed.')
  const notice = new Notification({ title, body })
  notice.on('click', () => {
    if (window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  notice.on('failed', (_event, error) => console.error('[notice] Failed', { title, error }))
  notice.show()
  console.info('[notice] Shown', { title, body })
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
  const clocks = new Map<string, ReminderState>()
  const holds = new Set<string>()
  const known = new Set<string>()
  const look = (startup = false): void => {
    if (window.isDestroyed()) return
    const projects = ctx.projects.list()
    for (const id of known) {
      if (projects.some(project => project.id === id)) continue
      clocks.delete(id)
      holds.delete(id)
      known.delete(id)
      window.webContents.send('perkos:event', { type: 'work/notice', projectId: id, announce: false })
    }
    for (const project of projects) {
      known.add(project.id)
      const { notice, count, held } = waitingNotice({ projectId: project.id, projectName: project.name, tasks: ctx.projects.board(project.id), messages: ctx.coordinator.messages(project.id), self: ctx.nodes.self().id, hub: ctx.nodes.list().length > 0, review: project.review, sparky: project.selfRepair !== false, autoRun: project.autoRun, reviewLimit: project.reviewLimit })
      const reminder = workReminder(Date.now(), count, clocks.get(project.id))
      const newHold = held && !holds.has(project.id)
      if (held) holds.add(project.id)
      else holds.delete(project.id)
      if (reminder.state === undefined) clocks.delete(project.id)
      else clocks.set(project.id, reminder.state)
      window.webContents.send('perkos:event', { type: 'work/notice', projectId: project.id, text: notice === undefined ? undefined : `${notice.title}. ${notice.body}`, announce: reminder.due || newHold })
      if (notice === undefined || (!reminder.due && !newHold)) continue
      if ((startup || !window.isFocused()) && Notification.isSupported()) showNotice(window, notice.title, notice.body)
    }
  }
  const offTasks = ctx.on('tasks/changed', () => look())
  const offQuestions = ctx.on('coordination/changed', () => look())
  const offProjects = ctx.on('projects/changed', () => look())
  const timer = setInterval(() => look(), 1000)
  const ready = (): void => look(true)
  window.webContents.on('did-finish-load', ready)
  look(true)
  return () => {
    clearInterval(timer)
    window.webContents.removeListener('did-finish-load', ready)
    offTasks()
    offQuestions()
    offProjects()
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
    if (approval === undefined || window.isDestroyed() || window.isFocused() || event.type !== 'turn/approval') return
    const agent = ctx.bots.get(event.botId)?.name ?? 'An agent'
    show(window, `${agent} asks to go further`, approval)
  })
  const offNodes = ctx.on('nodes/event', (nodeId, event) => {
    const approval = asking(event)
    if (approval === undefined || window.isDestroyed() || event.type !== 'turn/approval') return
    const { node, agent } = ctx.nodes.names(nodeId, event.botId)
    show(window, `${agent} on ${node} asks to go further`, approval)
  })
  return () => {
    offLocal()
    offNodes()
  }
}
