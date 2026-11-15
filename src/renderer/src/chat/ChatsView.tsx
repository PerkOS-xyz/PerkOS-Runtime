import { type ReactNode, useState } from 'react'
import { MonitorSmartphone, Search } from 'lucide-react'
import { type ChatGroup, type ChatRow, filterChats } from '../../../shared/chat-list'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { AgentOrb } from '../avatars/AgentOrb'

/** Short relative time: "now", "5 min", "3 h", "2 d". */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

/**
 * Chat: every agent in one list, on this computer and on the linked ones, with the conversation of the one that is
 * picked beside it. The list does not depend on which business is open.
 */
export function ChatsView({ groups, picked, onPick, children }: {
  groups: ChatGroup[]
  /** The key of the agent whose conversation shows. */
  picked: string | undefined
  onPick: (row: ChatRow) => void
  /** The conversation of the picked agent. */
  children: ReactNode
}) {
  const [typed, setTyped] = useState('')
  const shown = filterChats(groups, typed)
  return (
    <div className="chats">
      <aside className="chats-list" aria-label="Agents to talk to">
        <label className="chats-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" value={typed} placeholder="Find an agent" aria-label="Find an agent" onChange={event => setTyped(event.target.value)} />
        </label>
        <div className="chats-scroll">
          {shown.length === 0 && <p className="chats-none">{groups.length === 0 ? 'No agents yet.' : 'No agent by that name.'}</p>}
          {shown.map(group => (
            <section key={group.id} aria-label={group.label === '' ? 'Sparky' : group.label}>
              {group.label !== '' && <h3>{group.label}</h3>}
              <ul>
                {group.rows.map(row => (
                  <li key={row.key}>
                    <button type="button" className="chats-row" aria-current={picked === row.key ? 'true' : undefined} data-offline={row.offline} onClick={() => onPick(row)} title={row.offline ? `${row.bot.name}: its computer is offline. What you write waits and goes when it is back.` : row.bot.name}>
                      <AgentOrb name={row.bot.name} role={row.bot.role} {...(row.bot.avatar === undefined ? {} : { avatar: row.bot.avatar })} size={34} thinking={row.working} />
                      <span className="chats-row-text">
                        <span className="chats-row-name">
                          <span>{row.bot.name}</span>
                          {row.at !== undefined && <time dateTime={new Date(row.at).toISOString()}>{ago(row.at)}</time>}
                        </span>
                        <span className="chats-row-last">
                          {row.nodeId !== undefined && <MonitorSmartphone size={12} aria-hidden="true" />}
                          {/* Only what this computer knows: with no last message at hand it says what the agent is, never that nothing was said. */}
                          {row.working ? 'Answering now' : row.snippet !== undefined ? `${row.fromAgent === true ? '' : 'You: '}${row.snippet}` : row.bot.role === '' ? (row.bot.avatar === SPARKY_AVATAR ? 'Coordinator' : 'Generalist') : row.bot.role}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </aside>
      <div className="chats-pane">{children}</div>
    </div>
  )
}
