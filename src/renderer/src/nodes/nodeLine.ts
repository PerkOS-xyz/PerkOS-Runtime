import { computerUpdateLine, forcedStartLine } from '../../../shared/build-version'
import type { Bot, EncryptionKeyChange, NodeView, RuntimeStatus } from '../../../shared/contract'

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

/** What a linked computer is doing, in one line. */
export function nodeLine(node: NodeView): string {
  if (node.problem !== undefined) return node.problem
  const waiting = node.queued.filter(item => item.state === 'waiting').length
  const queue = waiting === 0 ? '' : ` · ${waiting} ${waiting === 1 ? 'message waits' : 'messages wait'} to go`
  const update = (node.state === 'online' ? forcedStartLine(node.updateForcedUntil) : undefined) ?? computerUpdateLine(node)
  if (update !== undefined) return update
  if (node.updateError) return node.updateError.split('\n')[0] ?? node.updateError
  return node.state === 'online' ? `Connected now${queue}` : `Offline, last seen ${ago(node.lastSeenAt)}. It reconnects by itself${queue}.`
}

export function encryptionLine(link: { name: string; encrypted?: boolean }): string {
  if (link.encrypted === true) return 'Encrypted connection'
  if (link.encrypted === false) return `Not encrypted yet: update ${link.name}`
  return 'Encryption pending'
}

/** The one-line notice for a linked computer whose encryption key was replaced, or undefined when it never was. */
export function encryptionKeyChangedLine(link: { encryptionKeyChanged?: EncryptionKeyChange }): string | undefined {
  const change = link.encryptionKeyChanged
  return change === undefined ? undefined : `Encryption key changed on ${new Date(change.at).toLocaleString()}: ${change.from} to ${change.to}`
}
