import type { NodeView } from '../../../shared/contract'
import { ago } from './useNodes'

/** What a linked computer is doing, in one line. */
export function nodeLine(node: NodeView): string {
  const waiting = node.queued.filter(item => item.state === 'waiting').length
  const queue = waiting === 0 ? '' : ` · ${waiting} ${waiting === 1 ? 'message waits' : 'messages wait'} to go`
  if (node.updatingTo) return `Updating to ${node.updatingTo}`
  if (node.updateError) return node.updateError.split('\n')[0] ?? node.updateError
  if (node.problem !== undefined) return node.problem
  return node.state === 'online' ? `Connected now${queue}` : `Offline, last seen ${ago(node.lastSeenAt)}. It reconnects by itself${queue}.`
}
