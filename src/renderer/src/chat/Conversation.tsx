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
export function Conversation({ speaker, team, history, live, notice, placeholder, empty, lead, above, compact = false, startAtTop = false, onSend, onStop }: {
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
  /** Open at the top, where the lead is, until the person writes or scrolls down. */
  startAtTop?: boolean
  onSend: (text: string) => void
  onStop: () => void
}) {
  const [draft, setDraft] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  // Follow the latest message while the person is at the bottom. Anything that
  // grows later, such as the lead filling in, keeps the end in view.
  const follow = useRef(!startAtTop)
  const authorOf = (botId: string | undefined): Bot => team?.find(bot => bot.id === botId) ?? speaker
  const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })
  const named = team !== undefined
  const liveAuthor = authorOf(live?.botId)

  useEffect(() => {
    const element = scroller.current
    if (element === null) return
    const toEnd = (): void => {
      if (follow.current) element.scrollTop = element.scrollHeight
    }
    const sizes = new ResizeObserver(toEnd)
    const watch = (): void => {
      sizes.disconnect()
      for (const child of Array.from(element.children)) sizes.observe(child)
      toEnd()
    }
    const children = new MutationObserver(watch)
    children.observe(element, { childList: true })
    watch()
    return () => {
      sizes.disconnect()
      children.disconnect()
    }
  }, [])

  // An answer on its way: follow it, even when it started from a quick start.
  useEffect(() => {
    if (live === undefined) return
    follow.current = true
    const element = scroller.current
    if (element !== null) element.scrollTop = element.scrollHeight
  }, [live?.turnId])

  const send = (): void => {
    const text = draft.trim()
    if (text === '' || live !== undefined) return
    setDraft('')
    follow.current = true
    onSend(text)
  }

  return (
    <>
      <div
        ref={scroller}
        className="transcript"
        data-compact={compact}
        aria-live="polite"
        onScroll={event => {
          const element = event.currentTarget
          // Only a transcript taller than its box has a bottom to follow.
          if (element.scrollHeight <= element.clientHeight + 1) return
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40
        }}
      >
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
