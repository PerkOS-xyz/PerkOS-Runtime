/**
 * Every agent the person can talk to, as one list: Sparky first, then the agents of each business on this
 * computer, the ones that work for no business, and the agents of every linked computer. One screen to reach any
 * of them, whichever business is open.
 */
import { SPARKY_AVATAR } from './avatars'
import type { Bot, NodeView, Org, RecentChat } from './contract'

/** One agent in the list. */
export interface ChatRow {
  /** Unique in the list: an agent here by its id, one elsewhere by its computer and its id. */
  key: string
  bot: Bot
  /** The linked computer the agent lives on; none for this computer. */
  nodeId?: string
  /** The last message of its chat, when this computer knows it. */
  snippet?: string
  /** Whether that last message was the agent's. */
  fromAgent?: boolean
  at?: number
  /** It is answering now. */
  working: boolean
  /** Its computer is switched off or unreachable. */
  offline: boolean
}

export interface ChatGroup {
  /** Unique among the groups: two businesses, or two computers, may share a name. */
  id: string
  /** Empty for the first group, which is Sparky's. */
  label: string
  rows: ChatRow[]
}

/** The key of an agent on this computer. */
export const localKey = (botId: string): string => `here:${botId}`
/** @returns whether the key is of an agent on this computer. */
export const isLocalKey = (key: string): boolean => key.startsWith('here:')
/** The key of an agent on a linked computer. */
export const nodeKey = (nodeId: string, botId: string): string => `node:${nodeId}:${botId}`

/**
 * @param input.recent - the last message of the chats touched most recently on this computer, newest first: a few,
 *   not all. An agent that is not among them may still have a conversation.
 * @param input.answering - the agents on this computer that are answering now.
 * @param input.teams - each linked computer's agents, by computer id.
 * @returns the groups in order, none of them empty. Inside a group the chats this computer knows were touched
 *   last come first, newest on top, then the rest by name.
 */
export function chatGroups(input: {
  bots: readonly Bot[]
  orgs: readonly Org[]
  recent: readonly RecentChat[]
  answering: ReadonlySet<string>
  nodes: readonly NodeView[]
  teams: Readonly<Record<string, { bots: readonly Bot[] } | undefined>>
}): ChatGroup[] {
  const last = new Map(input.recent.map(chat => [chat.botId, chat]))
  const here = (bot: Bot): ChatRow => {
    const chat = last.get(bot.id)
    return { key: localKey(bot.id), bot, ...(chat === undefined ? {} : { snippet: chat.snippet, fromAgent: chat.fromAgent, at: chat.at }), working: input.answering.has(bot.id), offline: false }
  }
  const order = (rows: ChatRow[]): ChatRow[] => [...rows].sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.bot.name.localeCompare(b.bot.name))
  const sparky = input.bots.filter(bot => bot.avatar === SPARKY_AVATAR)
  const rest = input.bots.filter(bot => bot.avatar !== SPARKY_AVATAR)
  const known = new Set(input.orgs.map(org => org.id))
  const groups: ChatGroup[] = [
    { id: 'sparky', label: '', rows: sparky.map(here) },
    ...input.orgs.map(org => ({ id: `business:${org.id}`, label: org.name, rows: order(rest.filter(bot => bot.orgId === org.id).map(here)) })),
    // No business, or one this computer no longer has.
    { id: 'none', label: 'No business', rows: order(rest.filter(bot => bot.orgId === undefined || !known.has(bot.orgId)).map(here)) },
    ...input.nodes.map(node => ({
      id: `computer:${node.id}`,
      label: `On ${node.name}${node.state === 'online' ? '' : ' · offline'}`,
      rows: order((input.teams[node.id]?.bots ?? []).map(bot => ({ key: nodeKey(node.id, bot.id), bot, nodeId: node.id, working: false, offline: node.state !== 'online' }))),
    })),
  ]
  return groups.filter(group => group.rows.length > 0)
}

/** @returns the groups with only the agents whose name or role holds what was typed; all of them when nothing was. */
export function filterChats(groups: readonly ChatGroup[], typed: string): ChatGroup[] {
  const wanted = typed.trim().toLowerCase()
  if (wanted === '') return [...groups]
  return groups.map(group => ({ ...group, rows: group.rows.filter(row => row.bot.name.toLowerCase().includes(wanted) || row.bot.role.toLowerCase().includes(wanted)) })).filter(group => group.rows.length > 0)
}

/** @returns the row with that key, wherever it is. */
export function findChat(groups: readonly ChatGroup[], key: string | undefined): ChatRow | undefined {
  return key === undefined ? undefined : groups.flatMap(group => group.rows).find(row => row.key === key)
}
