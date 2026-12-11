import { type SparkyFailure, waitingForSparky } from '../../../shared/sparky-recovery'
import { SparkyRecoveryAction, type SparkyRecoveryControls } from './SparkyRecovery'
import { createContext, Fragment, type ReactNode, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, AudioLines, ChevronDown, ChevronUp, Square, Volume2, VolumeX, X } from 'lucide-react'
import type { KnowledgeEvidenceSource } from '../../../shared/knowledge-evidence'
import type { ApprovalView, Bot, ChatMessage, ToolView } from '../../../shared/contract'
import { type LivePhase, liveLine } from '../../../shared/live-talk'
import { DictationControl } from './DictationButton'
import { useLiveTalk } from './useLiveTalk'
import { AgentOrb } from '../avatars/AgentOrb'
import { messageTime } from './message-time'
import { readSparkyDraft, saveSparkyDraft } from './sparky-draft'

/** An answer while it streams in. */
export interface LiveTurn {
  turnId: string
  source: string
  text: string
  status?: string
  /** The agent answering. */
  botId?: string
  /** Tools used so far, in order, when the agent works in a folder. */
  tools?: ToolView[]
  /** Approvals asked in this turn. */
  approvals?: ApprovalView[]
}

const TOOL_STATE = { running: 'Running', done: 'Done', failed: 'Failed' } as const
const HISTORY_PAGE_SIZE = 200

/** The tools an agent used, one line each, with what each returned behind a click. */
export function ToolTrail({ tools }: { tools: ToolView[] }) {
  if (tools.length === 0) return null
  return (
    <ol className="tool-trail" aria-label="Tools used">
      {tools.map(tool => (
        <li key={tool.id} data-state={tool.state}>
          <span className="tool-dot" aria-label={TOOL_STATE[tool.state]} />
          {tool.output === undefined || tool.output === ''
            ? <span className="tool-line"><b>{tool.name}</b> <code>{tool.title}</code></span>
            : (
              <details>
                <summary className="tool-line"><b>{tool.name}</b> <code>{tool.title}</code></summary>
                <pre>{tool.output}</pre>
              </details>
            )}
        </li>
      ))}
    </ol>
  )
}

const SETTLED = { allowed: 'Allowed once', refused: 'Refused', withdrawn: 'No longer needed', asking: '' } as const

/** A question the agent puts to the person before it may go further. */
export function ApprovalCard({ approval, name, onAlways, onAnswer }: {
  approval: ApprovalView
  name: string
  /** Let the agent reach the whole computer for the rest of this chat, then allow this request. */
  onAlways?: () => Promise<void>
  /** Where the answer goes, when the agent runs on another computer. */
  onAnswer?: (approvalId: string, allow: boolean) => Promise<void>
}) {
  const [sent, setSent] = useState(false)
  const send = async (allow: boolean): Promise<void> => (onAnswer === undefined ? window.perkos.chats.answer(approval.id, allow) : onAnswer(approval.id, allow))
  const answer = (allow: boolean): void => {
    setSent(true)
    send(allow).catch(() => setSent(false))
  }
  const always = (): void => {
    setSent(true)
    void onAlways?.().then(async () => send(true)).catch(() => setSent(false))
  }
  return (
    <div className="approval" data-state={approval.state} role={approval.state === 'asking' ? 'alertdialog' : undefined} aria-label={`${name} asks to go further`}>
      <div className="approval-head"><span>{name} asks to go further</span><code>{approval.tool}</code></div>
      {approval.reason !== '' && <p>{approval.reason}</p>}
      {approval.state === 'asking'
        ? (
          <div className="approval-actions">
            <button type="button" className="primary" disabled={sent} onClick={() => answer(true)}>Allow once</button>
            {onAlways !== undefined && (
              <button type="button" className="ghost" disabled={sent} onClick={always} title={`${name} may then run any command on this computer without asking, in this chat`}>Allow for this chat</button>
            )}
            <button type="button" className="ghost" disabled={sent} onClick={() => answer(false)}>Refuse</button>
          </div>
        )
        : <span className="approval-settled">{SETTLED[approval.state]}</span>}
    </div>
  )
}

/**
 * An answer's text with the little Markdown models still write: **bold** shows
 * as bold, `code` as code, and the marks of headings, quotes and bullets go. Nothing else is
 * interpreted, so a reply can never add markup to the page.
 */
export function AnswerText({ text }: { text: string }) {
  const lines = text.split('\n').map(line => line.replace(/^\s{0,3}(#{1,6}\s+|>\s?)/, '').replace(/^(\s*)[*-]\s+/, '$1• '))
  return (
    <>
      {lines.map((line, index) => (
        <span key={index}>
          {line.split(/\*\*(.+?)\*\*/g).map((part, piece) => (piece % 2 === 1
            ? <strong key={piece}>{part}</strong>
            : part.split(/`([^`]+)`/g).map((bit, index) => (index % 2 === 1 ? <code key={`${piece}-${index}`} className="inline-code">{bit}</code> : bit))))}
          {index < lines.length - 1 ? '\n' : ''}
        </span>
      ))}
    </>
  )
}

function ReplyText({ text, bubble }: { text: string; bubble: boolean }) {
  const answer = <AnswerText text={text} />
  return bubble ? <div className="msg-reply">{answer}</div> : answer
}

const RecoveryControls = createContext<SparkyRecoveryControls | undefined>(undefined)

function SavedRecoveryAction({ failure, requestId }: { failure: SparkyFailure; requestId: string }) {
  const controls = useContext(RecoveryControls)
  return <SparkyRecoveryAction failure={failure} requestId={requestId} controls={controls} />
}

/**
 * A conversation: the messages, the answer as it streams, and the box to write
 * in. Used by an agent's own chat and by a project's chats. Where several
 * agents speak, each answer shows its author's face and name.
 */
export function Conversation({ speaker, team, authorLabel, history, live, completed, notice, placeholder, draftKey, knowledgeChatId, empty, lead, above, foot, dock, card, compact = false, messageBubbles = false, multilineComposer = false, startAtTop = false, searchable = false, liveTalk = false, showVoiceLabels = false, onTalk, onSend, onSpokenSend, onStop, onAllowAll, onAnswer, sparkyRecovery }: {
  /** Who answers, or who answers first. */
  speaker: Bot
  /** Where several agents speak: who can, so each answer shows its author. */
  team?: Bot[]
  /** The displayed byline for a settled message, or for the live reply when no message is supplied. */
  authorLabel?: (message?: ChatMessage) => string
  history: ChatMessage[]
  live: LiveTurn | undefined
  /** The last turn confirmed by the live store, including turns that finish between renders. */
  completed?: ChatMessage | undefined
  notice: string | undefined
  placeholder: string
  draftKey?: string
  knowledgeChatId?: string
  /** What shows before the first message. */
  empty: ReactNode
  /** What always opens the conversation, above its messages. */
  lead?: ReactNode
  /** What sits just above the box to write in, such as quick starts. */
  above?: ReactNode
  /** What sits inside the box to write in, under the words, such as what the agent thinks with. */
  foot?: ReactNode
  /** A panel between the conversation and the box to write in, such as a terminal. */
  dock?: ReactNode
  /** What an answer the app drew shows in place of its words, such as Sparky's status cards; undefined for words. */
  card?: (message: ChatMessage) => ReactNode | undefined
  /** Offered on approvals: let the agent reach the whole computer for the rest of the chat. */
  onAllowAll?: () => Promise<void>
  /** Where approvals are answered, when the agent runs on another computer. */
  onAnswer?: (approvalId: string, allow: boolean) => Promise<void>
  compact?: boolean
  messageBubbles?: boolean
  multilineComposer?: boolean
  /** Open at the top, where the lead is, until the person writes or scrolls down. */
  startAtTop?: boolean
  /** Offer full-history search. */
  searchable?: boolean
  /** Offer a live conversation: the agent listens, answers out loud and listens again. Only on this computer. */
  liveTalk?: boolean
  showVoiceLabels?: boolean
  /** Told where the live conversation stands, so the page around it can show it. */
  onTalk?: (phase: LivePhase) => void
  onSend: (text: string) => void | Promise<boolean>
  /** Handle a spoken reply to an app card and return the id of the result to wait for. */
  onSpokenSend?: (text: string, proposalId: string) => string | undefined
  onStop: () => void
  sparkyRecovery?: SparkyRecoveryControls | undefined
}) {
  const scroller = useRef<HTMLDivElement>(null)
  // Keep the end in view while the person is following the latest message.
  const follow = useRef(!startAtTop)
  const shownWorkload = useRef<Element | null>(null)
  const beforePrepend = useRef<number | undefined>(undefined)
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE)
  const searchInput = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState(0)
  const term = query.trim().toLowerCase().replace(/\s+/g, ' ')
  const searching = term !== ''
  const matches = useMemo(() => {
    const found: number[] = []
    if (term === '') return found
    const taskCode = /^task-\d+$/.test(term) ? new RegExp(`\\b${term}\\b`) : undefined
    history.forEach((message, index) => {
      const content = message.content.toLowerCase()
      if (taskCode?.test(content) ?? content.replace(/\s+/g, ' ').includes(term)) found.push(index)
    })
    return found
  }, [history, term])
  const selected = Math.min(selection, matches.length - 1)
  const selectedIndex = matches[selected]
  const activeMatch = useRef<HTMLDivElement>(null)
  const latestStart = Math.max(0, history.length - visibleCount)
  const earlierMatch = selectedIndex !== undefined && selectedIndex < latestStart
  const firstVisible = earlierMatch ? Math.floor(selectedIndex / HISTORY_PAGE_SIZE) * HISTORY_PAGE_SIZE : latestStart
  const endVisible = earlierMatch ? firstVisible + HISTORY_PAGE_SIZE : history.length

  const showEarlier = (): void => {
    const element = scroller.current
    if (element === null) return
    follow.current = false
    beforePrepend.current = element.scrollHeight
    setVisibleCount(count => count + HISTORY_PAGE_SIZE)
  }
  useLayoutEffect(() => {
    const element = scroller.current
    if (element === null || beforePrepend.current === undefined) return
    // Hold the current rows in view when older ones are inserted above them.
    element.scrollTop += element.scrollHeight - beforePrepend.current
    beforePrepend.current = undefined
  }, [firstVisible])
  useEffect(() => {
    if (history.length === 0) setVisibleCount(HISTORY_PAGE_SIZE)
  }, [history.length])

  const updateSearch = (value: string): void => {
    setQuery(value)
    setSelection(0)
  }
  const moveMatch = (direction: number): void => {
    if (matches.length > 0) setSelection((selected + direction + matches.length) % matches.length)
  }

  const wasSearching = useRef(false)
  useEffect(() => {
    const element = scroller.current
    if (element === null) return
    if (searching) {
      const row = activeMatch.current
      if (row !== null) {
        const bounds = row.getBoundingClientRect()
        const inset = Math.max(0, (element.clientHeight - bounds.height) / 2)
        element.scrollTop += bounds.top - element.getBoundingClientRect().top - inset
      }
    } else if (wasSearching.current) {
      follow.current = true
      shownWorkload.current = element.lastElementChild
      element.scrollTop = element.scrollHeight
    }
    wasSearching.current = searching
  }, [searching, matches, selected, term])
  const authorOf = (botId: string | undefined): Bot => team?.find(bot => bot.id === botId) ?? speaker
  const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })
  const liveAuthor = authorOf(live?.botId)
  const waiting = useMemo(() => waitingForSparky(history), [history])
  const evidenceIds = useMemo(() => knowledgeChatId === undefined ? '[]' : JSON.stringify(
    history.slice(firstVisible, endVisible).flatMap(message =>
      message.role === 'assistant' && message.id !== undefined ? [message.id] : []),
  ), [knowledgeChatId, history, firstVisible, endVisible])
  const [evidence, setEvidence] = useState<{ chatId: string; sources: Record<string, KnowledgeEvidenceSource[]> }>()
  useEffect(() => {
    const api = window.perkos
    const readEvidence = api?.chats?.knowledgeEvidence
    if (knowledgeChatId === undefined || readEvidence === undefined || evidenceIds === '[]') return
    let active = true
    let request = 0
    const refresh = () => {
      const next = ++request
      setEvidence(previous => previous?.chatId !== knowledgeChatId ? undefined : {
        chatId: knowledgeChatId, sources: Object.fromEntries(Object.keys(previous.sources).map(id => [id, []])),
      })
      void readEvidence(knowledgeChatId, JSON.parse(evidenceIds) as string[]).then(sources => {
        if (active && request === next) setEvidence({ chatId: knowledgeChatId, sources })
      }, () => { if (active && request === next) setEvidence(undefined) })
    }
    refresh()
    const stop = api?.onEvent?.(event => {
      if (event.type === 'knowledge' || event.type === 'knowledge/privacy') refresh()
    })
    return () => { active = false; stop?.() }
  }, [knowledgeChatId, evidenceIds])
  const settled = useMemo(() => {
    const days = new Set<string>()
    const matched = new Set(matches)
    const now = new Date()
    return history.slice(firstVisible, endVisible).map((message, offset) => {
      const index = firstVisible + offset
      const active = index === selectedIndex
      const highlight = {
        'data-search-match': active ? 'active' : matched.has(index) ? 'true' : undefined,
        ref: active ? activeMatch : undefined,
      }
      const when = messageTime(message.at, now)
      const divider = when !== undefined && !days.has(when.day)
      if (when !== undefined) days.add(when.day)
      const timestamp = <span className="msg-time">{when !== undefined && <time dateTime={when.iso} title={when.full}>{when.time}</time>}</span>
      const dateDivider = divider && <div className="msg-date">{when?.label}</div>
      if (message.role === 'user') return (
        <Fragment key={message.id ?? `${message.at}-${index}`}>
          {dateDivider}
          <div className="msg user" {...highlight}>{message.content}
            {message.id !== undefined && waiting.has(message.id) && <small className="sparky-waiting">Waiting for Sparky</small>}
            {timestamp}
          </div>
        </Fragment>
      )
      const author = authorOf(message.botId)
      const sources = message.id !== undefined && evidence?.chatId === knowledgeChatId ? evidence?.sources[message.id] : undefined
      return (
        <Fragment key={message.id ?? `${message.at}-${index}`}>
          {dateDivider}
          <div className="msg-row" {...highlight} data-workload={message.card?.kind === 'workload' || undefined}>
            <AgentOrb name={author.name} role={author.role} {...faceOf(author)} size={compact ? 26 : 30} />
            <div className="msg assistant">
              <span className="msg-author">{authorLabel?.(message) ?? author.name}{when !== undefined && <> · {timestamp}</>}</span>
              {message.tools !== undefined && <ToolTrail tools={message.tools} />}
              {card?.(message) ?? (message.content !== '' && <ReplyText text={message.content} bubble={messageBubbles} />)}
              {sources !== undefined && <details className="stamp">
                <summary>Knowledge sources</summary>
                {sources.length === 0 ? <span role="status">Checking sources…</span> : <ul>{sources.map(({ title, state }, index) => <li key={index}>{state === 'restricted' ? 'Restricted source'
                  : state === 'unavailable' ? 'Source unavailable' : state === 'changed' ? `${title} · Changed since this reply` : title}</li>)}</ul>}
              </details>}
              {'privacyNotice' in message && typeof message.privacyNotice === 'string' && <span className="stamp">{message.privacyNotice}</span>}
              {message.sparkyFailure !== undefined && message.replyTo !== undefined && waiting.get(message.replyTo) === message
                && <SavedRecoveryAction failure={message.sparkyFailure} requestId={message.replyTo} />}
              {message.source !== undefined && <span className="stamp">{message.source}{message.partial === true ? ' · stopped' : ''}</span>}
            </div>
          </div>
        </Fragment>
      )
    })
  }, [history, speaker, team, authorLabel, compact, card, messageBubbles, matches, selectedIndex, firstVisible, endVisible, waiting, knowledgeChatId, evidence])

  const searchInProgress = useRef(searching)
  searchInProgress.current = searching
  useEffect(() => {
    const element = scroller.current
    if (element === null) return
    const toEnd = (): void => {
      if (searchInProgress.current) return
      const last = element.lastElementChild
      if (last?.hasAttribute('data-workload') && last !== shownWorkload.current) {
        shownWorkload.current = last
        follow.current = false
        element.scrollTop += last.getBoundingClientRect().top - element.getBoundingClientRect().top
      } else if (follow.current) element.scrollTop = element.scrollHeight
    }
    const sizes = new ResizeObserver(toEnd)
    const watch = (): void => {
      sizes.disconnect()
      sizes.observe(element)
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
    if (live === undefined || searchInProgress.current) return
    follow.current = true
    const element = scroller.current
    if (element !== null) element.scrollTop = element.scrollHeight
  }, [live?.turnId])

  const send = (text: string): void | Promise<boolean> => {
    follow.current = true
    return onSend(text)
  }

  return (
    <>
      {searchable && (
        <div className="chat-search" role="search" aria-label="Chat messages">
          <input ref={searchInput} type="search" aria-label="Search messages" placeholder="Search messages" value={query}
            onChange={event => updateSearch(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault()
                updateSearch('')
              } else if (event.key === 'Enter') {
                event.preventDefault()
                moveMatch(event.shiftKey ? -1 : 1)
              }
            }} />
          {searching && <>
            <span className="chat-search-count" role="status">{matches.length === 0 ? 'No matches' : `${selected + 1} of ${matches.length}`}</span>
            <button type="button" className="ghost" aria-label="Previous match" title="Previous match" disabled={matches.length < 2} onClick={() => moveMatch(-1)}><ChevronUp aria-hidden="true" /></button>
            <button type="button" className="ghost" aria-label="Next match" title="Next match" disabled={matches.length < 2} onClick={() => moveMatch(1)}><ChevronDown aria-hidden="true" /></button>
          </>}
          {query !== '' && <button type="button" className="ghost" aria-label="Clear search" title="Clear search" onClick={() => {
            updateSearch('')
            searchInput.current?.focus()
          }}><X aria-hidden="true" /></button>}
        </div>
      )}
      <div
        ref={scroller}
        className="transcript"
        data-compact={compact}
        data-message-bubbles={messageBubbles || undefined}
        data-earlier-match={earlierMatch || undefined}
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
        {!searching && latestStart > 0 && <button type="button" className="ghost chat-show-earlier" onClick={showEarlier}>Show earlier messages</button>}
        <RecoveryControls.Provider value={sparkyRecovery}>{settled}</RecoveryControls.Provider>
        {live !== undefined && (
          <div className="msg-row">
            <AgentOrb name={liveAuthor.name} role={liveAuthor.role} {...faceOf(liveAuthor)} size={compact ? 26 : 30} thinking />
            <div className="msg assistant">
              <span className="msg-author">{authorLabel?.() ?? liveAuthor.name}<span className="msg-time" /></span>
              {live.tools !== undefined && <ToolTrail tools={live.tools} />}
              {live.approvals?.map(approval => <ApprovalCard key={approval.id} approval={approval} name={liveAuthor.name} {...(onAllowAll === undefined ? {} : { onAlways: onAllowAll })} {...(onAnswer === undefined ? {} : { onAnswer })} />)}
              {live.text === '' ? <span className="stamp">{live.status ?? `Thinking · ${live.source}`}</span> : <ReplyText text={live.text} bubble={messageBubbles} />}
            </div>
          </div>
        )}
        {notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
      </div>

      {dock}
      <Composer
        key={draftKey}
        {...{ speaker, history, live, completed, notice, placeholder, draftKey, above, foot, compact, multilineComposer, liveTalk, showVoiceLabels, onStop }}
        {...(onTalk === undefined ? {} : { onTalk })}
        {...(onSpokenSend === undefined ? {} : { onSpokenSend })}
        onSend={onSend}
        onTypedSend={send}
      />
    </>
  )
}

function Composer({ speaker, history, live, completed, notice, placeholder, draftKey, above, foot, compact, multilineComposer, liveTalk, showVoiceLabels, onTalk, onSend, onSpokenSend, onTypedSend, onStop }: Pick<
  Parameters<typeof Conversation>[0],
  'speaker' | 'history' | 'live' | 'completed' | 'notice' | 'placeholder' | 'draftKey' | 'above' | 'foot' | 'compact' | 'multilineComposer' | 'liveTalk' | 'showVoiceLabels' | 'onTalk' | 'onSend' | 'onSpokenSend' | 'onStop'
> & { onTypedSend: (text: string) => void | Promise<boolean> }) {
  const [draft, showDraft] = useState(() => draftKey === undefined ? '' : readSparkyDraft(draftKey))
  const currentDraft = useRef(draft)
  const sending = useRef(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const setDraft = (text: string): void => {
    currentDraft.current = text
    if (draftKey !== undefined) setSaveFailed(!saveSparkyDraft(draftKey, text))
    showDraft(text)
  }
  // One dictation for the box. With no live conversation on, what was said lands in the box and is never sent.
  const talk = useLiveTalk({ enabled: liveTalk === true, name: speaker.name, history, live, completed, notice, onSend, onSpokenSend, onDraft: text => {
    const previous = currentDraft.current
    setDraft(previous + (previous && !/\s$/.test(previous) ? ' ' : '') + text)
  } })
  const talking = liveTalk && talk.supported
  const line = talking ? liveLine(talk.state, speaker.name, !talk.voice ? 'no-voice' : talk.muted ? 'muted' : undefined) : ''
  useEffect(() => { onTalk?.(talk.state.phase) }, [onTalk, talk.state.phase])

  const send = (): void => {
    const text = draft.trim()
    if (text === '' || live !== undefined || sending.current) return
    talk.asked()
    const sent = onTypedSend(text)
    if (sent === undefined) setDraft('')
    else {
      sending.current = true
      void sent.then(accepted => {
        if (accepted && currentDraft.current === draft
          && (draftKey === undefined || readSparkyDraft(draftKey) === draft)) setDraft('')
      }).finally(() => { sending.current = false })
    }
  }

  const voiceControl = talking && (
    <button type="button" className="ghost live-toggle" role={showVoiceLabels ? 'switch' : undefined} aria-checked={showVoiceLabels ? talk.enabled : undefined} aria-pressed={showVoiceLabels ? undefined : talk.enabled} aria-label={showVoiceLabels ? 'Live' : 'Live conversation'} title={talk.enabled ? 'Turn off Live' : 'Keep listening after each reply when you start with the microphone'} onClick={talk.toggle}>
      <AudioLines size={18} aria-hidden="true" />
      {showVoiceLabels && <span>Live</span>}
    </button>
  )

  const dictationError = talk.dictation.error
  const failedOnLiveLine = talk.state.failed === true && line === dictationError
  const voiceButtons = (
    <>
      <DictationControl dictation={talk.dictation} disabled={talk.state.phase === 'speaking'} quiet={multilineComposer || failedOnLiveLine} />
      {voiceControl}
      {talking && talk.voice && (showVoiceLabels || talk.on) && (
        <button type="button" className="ghost live-mute" data-voice={talk.muted ? 'off' : 'on'} aria-pressed={showVoiceLabels ? talk.muted : undefined} aria-label={showVoiceLabels ? 'Mute' : talk.muted ? `Voice off. Press to hear ${speaker.name}` : `Voice on. Press to mute ${speaker.name}`} title={talk.muted ? `${speaker.name} answers in text only. Press to hear him.` : `${speaker.name} answers out loud. Press to mute him.`} onClick={() => talk.setMuted(!talk.muted)}>
          {talk.muted ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
          <span>{showVoiceLabels ? 'Mute' : talk.muted ? 'Voice off' : 'Voice on'}</span>
        </button>
      )}
    </>
  )
  const emptyDraft = draft.trim() === ''
  const focusableSend = multilineComposer && foot !== undefined
  const box = (
    <div className="composer-box" data-talk={talking && talk.on ? talk.state.phase : undefined} data-foot={!multilineComposer && foot !== undefined ? 'true' : undefined}>
      <div className="composer-row">
        <textarea
          rows={multilineComposer ? 3 : 1}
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
        {!multilineComposer && voiceButtons}
        {live !== undefined
          ? <button type="button" className="ghost send-stop" aria-label="Stop" title="Stop the answer" onClick={onStop}><Square size={14} aria-hidden="true" /></button>
          : <button type="button" className="primary send-go" aria-label="Send" title="Send (Enter)" onClick={send} disabled={!focusableSend && emptyDraft} aria-disabled={focusableSend && emptyDraft ? true : undefined}><ArrowUp size={18} aria-hidden="true" /></button>}
        {multilineComposer && foot !== undefined && <div className="composer-foot">{foot}</div>}
      </div>
      {!multilineComposer && foot !== undefined && <div className="composer-foot">{foot}</div>}
    </div>
  )
  return (
    <div className="composer" data-compact={compact}>
      {(!multilineComposer || foot !== undefined) && above}
      {saveFailed && <p role="alert">Sparky’s draft could not be saved.</p>}
      {line !== '' && <p className="live-line" role={talk.state.failed === true ? 'alert' : 'status'} data-phase={talk.state.phase} data-failed={talk.state.failed}>{line}</p>}
      {multilineComposer ? (
        <>
          {dictationError && !failedOnLiveLine && <p className="live-line" role="alert" data-failed="true">{dictationError}</p>}
          <div className="project-composer">
            {foot === undefined && above}
            {box}
            {talk.dictation.supported && <div className="project-composer-voice" data-voice-labels={showVoiceLabels}>{voiceButtons}</div>}
          </div>
        </>
      ) : box}
    </div>
  )
}
