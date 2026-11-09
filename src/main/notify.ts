/**
 * Notices from the operating system when an agent waits for the person: an
 * approval asked on a linked computer, or here while the window is not in
 * front. A click brings the window forward.
 */
import type { Context } from '@deepseek-ai/cordis'
import { type BrowserWindow, Notification } from 'electron'
import type { ApprovalView, CoreEvent } from '../shared/contract'
import type {} from './core/bots'
import type {} from './core/chats'
import type {} from './core/nodes'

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
