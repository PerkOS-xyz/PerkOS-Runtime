import type { Bot, ComputerVersion, NodeView, RuntimeStatus } from '../../../shared/contract'

/** What shows of one linked computer: its agents and models, live while it is online and as last saved while it is not. */
export interface NodeTeam {
  bots: Bot[]
  runtimes: RuntimeStatus[]
}

/**
 * @param at - when something last happened.
 * @returns how long ago, in a few words.
 */
export function ago(at: number | undefined): string {
  if (at === undefined) return 'not yet'
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString()
}

export function computerUpdateLine(computer: ComputerVersion): string | undefined {
  if (!computer.updatingTo) return undefined
  return computer.updatePending ? 'Update waits for merges to settle' : 'Updating after the current runs'
}

/** What a linked computer is doing, in one line. */
export function nodeLine(node: NodeView): string {
  const waiting = node.queued.filter(item => item.state === 'waiting').length
  const queue = waiting === 0 ? '' : ` · ${waiting} ${waiting === 1 ? 'message waits' : 'messages wait'} to go`
  const update = (node.state === 'online' ? forcedStartLine(node.updateForcedUntil) : undefined) ?? computerUpdateLine(node)
  if (update !== undefined) return update
  if (node.updateError) return node.updateError.split('\n')[0] ?? node.updateError
  if (node.problem !== undefined) return node.problem
  return node.state === 'online' ? `Connected now${queue}` : `Offline, last seen ${ago(node.lastSeenAt)}. It reconnects by itself${queue}.`
}

export function forcedStartLine(until: number | undefined, now = Date.now()): string | undefined {
  if (until === undefined) return undefined
  const minutes = Math.max(1, Math.ceil((until - now) / 60_000))
  return `Starts after this computer updates (forced, about ${minutes} min)`
}
