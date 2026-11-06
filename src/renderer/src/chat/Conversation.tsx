import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Bot, ChatMessage } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'

/** An answer while it streams in. */
export interface LiveTurn {
  turnId: string
  source: string
  text: string
  status?: string
}

/**
 * A conversation with one agent who answers: the messages, the answer as it
 * streams, and the box to write in. Used by an agent's own chat and by a
 * project's chat, where Sparky answers.
 */
export function Conversation({ speaker, history, live, notice, placeholder, empty, compact = false, onSend, onStop }: {
  speaker: Bot
  history: ChatMessage[]
  live: LiveTurn | undefined
  notice: string | undefined
  placeholder: string
  /** What shows before the first message. */
  empty: ReactNode
  compact?: boolean
  onSend: (text: string) => void
  onStop: () => void
}) {
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const face = speaker.avatar === undefined ? {} : { avatar: speaker.avatar }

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
        {history.length === 0 && live === undefined && empty}
        {history.map(message => (
          message.role === 'assistant'
            ? (
              <div key={`${message.at}-${message.role}`} className="msg-row">
                <AgentOrb name={speaker.name} role={speaker.role} {...face} size={compact ? 26 : 30} />
                <div className="msg assistant">
                  {message.content}
                  {message.source !== undefined && <span className="stamp">{message.source}{message.partial === true ? ' · stopped' : ''}</span>}
                </div>
              </div>
            )
            : <div key={`${message.at}-${message.role}`} className="msg user">{message.content}</div>
        ))}
        {live !== undefined && (
          <div className="msg-row">
            <AgentOrb name={speaker.name} role={speaker.role} {...face} size={compact ? 26 : 30} thinking />
            <div className="msg assistant">
              {live.text === '' ? <span className="stamp">{live.status ?? `Thinking · ${live.source}`}</span> : live.text}
            </div>
          </div>
        )}
        {notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
        <div ref={end} />
      </div>

      <div className="composer" data-compact={compact}>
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
