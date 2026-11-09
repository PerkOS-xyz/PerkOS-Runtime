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
import type {} from './core/nodes'
import type {} from './core/projects'
import { type Notice, questionNotices, reviewNotices, Told } from './notices'

/** One approval is announced once, however often its turn repeats it. */
const announced = new Set<string>()

function show(window: BrowserWindow, title: string, approval: ApprovalView): void {
  if (!Notification.isSupported() || announced.has(approval.id)) return
  announced.add(approval.id)
  if (announced.size > 500) announced.delete(announced.values().next().value as string)
  const notice = new Notification({ title, body: approval.reason === '' ? approval.tool : `${approval.tool}: ${approval.reason}`.slice(0, 240) })
  notice.on('click', () => {
    if (window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  notice.show()
}

/**
 * Tell the person, while the window is not in front, about work ready for
 * review and the lead Sparky's questions, from every computer of a project.
 * @param ctx - the core context.
 * @param window - the app's window.
 * @returns a disposer.
 */
export function notifyWork(ctx: Context, window: BrowserWindow): () => void {
  const told = new Told()
  const seeded = new Set<string>()
  const tell = (notices: Notice[]): void => {
    if (!Notification.isSupported() || window.isDestroyed() || window.isFocused()) return
    for (const each of notices) {
      const notice = new Notification({ title: each.title, body: each.body })
      notice.on('click', () => {
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
      })
      notice.show()
    }
  }
  const look = (projectId: string): { name: string; self: string; hub: boolean; seeding: boolean } | undefined => {
    const project = ctx.projects.project(projectId)
    if (project === undefined) return undefined
    return { name: project.name, self: ctx.nodes.self().id, hub: ctx.nodes.list().length > 0, seeding: false }
  }
  // What already waits when the app starts was seen before: remember it without telling.
  for (const project of ctx.projects.list()) {
    seeded.add(project.id)
    const self = ctx.nodes.self().id
    const hub = ctx.nodes.list().length > 0
    reviewNotices({ projectId: project.id, projectName: project.name, tasks: ctx.projects.board(project.id), self, hub, told, seeding: true })
    questionNotices({ projectId: project.id, projectName: project.name, messages: ctx.coordinator.messages(project.id), self, hub, told, seeding: true })
  }
  const offTasks = ctx.on('tasks/changed', (projectId, tasks) => {
    const seen = look(projectId)
    if (seen === undefined) return
    tell(reviewNotices({ projectId, projectName: seen.name, tasks, self: seen.self, hub: seen.hub, told, seeding: !seeded.has(projectId) }))
    seeded.add(projectId)
  })
  const offQuestions = ctx.on('coordination/changed', (projectId, _lead, messages) => {
    const seen = look(projectId)
    if (seen === undefined) return
    tell(questionNotices({ projectId, projectName: seen.name, messages, self: seen.self, hub: seen.hub, told, seeding: false }))
  })
  return () => {
    offTasks()
    offQuestions()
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
