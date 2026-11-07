import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Bot, ChatMessage } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'

/** An answer while it streams in. */
export interface LiveTurn {
  turnId: string
  source: string
  text: string
  status?: string
  /** The agent answering. */
  botId?: string
}

/**
 * An answer's text with the little Markdown models still write: **bold** shows
 * as bold, and the marks of headings, quotes and bullets go. Nothing else is
 * interpreted, so a reply can never add markup to the page.
 */
export function AnswerText({ text }: { text: string }) {
  const lines = text.split('\n').map(line => line.replace(/^\s{0,3}(#{1,6}\s+|>\s?)/, '').replace(/^(\s*)[*-]\s+/, '$1• '))
  return (
    <>
      {lines.map((line, index) => (
        <span key={index}>
          {line.split(/\*\*(.+?)\*\*/g).map((part, piece) => (piece % 2 === 1 ? <strong key={piece}>{part}</strong> : part))}
          {index < lines.length - 1 ? '\n' : ''}
        </span>
      ))}
    </>
  )
}

/**
 * A conversation: the messages, the answer as it streams, and the box to write
 * in. Used by an agent's own chat and by a project's chats. Where several
 * agents speak, each answer shows its author's face and name.
 */
export function Conversation({ speaker, team, history, live, notice, placeholder, empty, lead, above, compact = false, onSend, onStop }: {
  /** Who answers, or who answers first. */
  speaker: Bot
  /** Where several agents speak: who can, so each answer shows its author. */
  team?: Bot[]
  history: ChatMessage[]
  live: LiveTurn | undefined
  notice: string | undefined
  placeholder: string
  /** What shows before the first message. */
  empty: ReactNode
  /** What always opens the conversation, above its messages. */
  lead?: ReactNode
  /** What sits just above the box to write in, such as quick starts. */
  above?: ReactNode
  compact?: boolean
  onSend: (text: string) => void
  onStop: () => void
}) {
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const authorOf = (botId: string | undefined): Bot => team?.find(bot => bot.id === botId) ?? speaker
  const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })
  const named = team !== undefined
  const liveAuthor = authorOf(live?.botId)

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [history.length, live?.text])

  const send = (): void => {
    const text = draft.trim()
    if (text === '' || live !== undefined) return
    setDraft('')
    onSend(text)
  }

  return (
    <>
      <div className="transcript" data-compact={compact} aria-live="polite">
        {lead}
        {history.length === 0 && live === undefined && empty}
        {history.map(message => {
          if (message.role === 'user') return <div key={`${message.at}-${message.role}`} className="msg user">{message.content}</div>
          const author = authorOf(message.botId)
          return (
            <div key={`${message.at}-${message.role}-${message.botId ?? ''}`} className="msg-row">
              <AgentOrb name={author.name} role={author.role} {...faceOf(author)} size={compact ? 26 : 30} />
              <div className="msg assistant">
                {named && <span className="msg-author">{author.name}</span>}
                <AnswerText text={message.content} />
                {message.source !== undefined && <span className="stamp">{message.source}{message.partial === true ? ' · stopped' : ''}</span>}
              </div>
            </div>
          )
        })}
        {live !== undefined && (
          <div className="msg-row">
            <AgentOrb name={liveAuthor.name} role={liveAuthor.role} {...faceOf(liveAuthor)} size={compact ? 26 : 30} thinking />
            <div className="msg assistant">
              {named && <span className="msg-author">{liveAuthor.name}</span>}
              {live.text === '' ? <span className="stamp">{live.status ?? `Thinking · ${live.source}`}</span> : <AnswerText text={live.text} />}
            </div>
          </div>
        )}
        {notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
        <div ref={end} />
      </div>

      <div className="composer" data-compact={compact}>
        {above}
        <div className="composer-box">
          <textarea
            rows={1}
            value={draft}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                send()
              }
            }}
          />
          {live !== undefined
            ? <button type="button" className="ghost" onClick={onStop}>Stop</button>
            : <button type="button" className="primary" onClick={send} disabled={draft.trim() === ''}>Send</button>}
        </div>
      </div>
    </>
  )
}
