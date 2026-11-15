import { useEffect, useRef, useState } from 'react'
import type { ChatMessage } from '../../../shared/contract'
import { LIVE_OFF, type LiveEvent, type LiveState, liveStep } from '../../../shared/live-talk'
import { canSpeak, speak } from './speak'
import { type Dictation, useDictation } from './useDictation'

/** A live conversation in a window: the rules of `live-talk`, with this computer's microphone and voice. */
export interface LiveTalk {
  /** False where this computer cannot listen. */
  supported: boolean
  state: LiveState
  on: boolean
  /** The agent answers in text only. */
  muted: boolean
  /** Whether this window has a voice at all. */
  voice: boolean
  toggle(): void
  setMuted(muted: boolean): void
  /** The person sent something by hand. */
  asked(): void
  /** The one dictation of the box: the live conversation listens through it. */
  dictation: Dictation
}

const MUTED = 'perkos.live-talk.muted'
const readMuted = (): boolean => {
  try { return window.localStorage.getItem(MUTED) === '1' } catch { return false }
}

/** How long a finished turn may take to show its answer, and an unanswered message to start one. */
const ANSWER_SHOWS_MS = 3000
const TURN_STARTS_MS = 20_000

/**
 * @param input.onSend - sends what the person said.
 * @param input.onDraft - what was dictated while no live conversation is on: it goes in the box, never sent.
 */
export function useLiveTalk(input: { name: string; history: ChatMessage[]; live: unknown; onSend: (text: string) => void; onDraft: (text: string) => void }): LiveTalk {
  const [state, setState] = useState<LiveState>(LIVE_OFF)
  const [muted, setMutedState] = useState(readMuted)
  const now = useRef<LiveState>(LIVE_OFF)
  const quiet = useRef(muted)
  const hush = useRef<(() => void) | undefined>(undefined)
  const latest = useRef(input)
  latest.current = input
  // The turn this conversation waits for: how long the history was when it was asked, and whether it began.
  const asked = useRef({ length: 0, began: false })
  const dictation = useRef<Dictation | undefined>(undefined)

  const dispatch = (event: LiveEvent): void => {
    const step = liveStep(now.current, event, quiet.current || !canSpeak())
    now.current = step.state
    setState(step.state)
    for (const effect of step.effects) {
      if (effect.kind === 'listen') dictation.current?.begin()
      else if (effect.kind === 'stop-listening') dictation.current?.cancel()
      else if (effect.kind === 'send') {
        asked.current = { length: latest.current.history.length, began: false }
        latest.current.onSend(effect.text)
      } else if (effect.kind === 'speak') hush.current = speak(effect.text, () => { hush.current = undefined; dispatch({ type: 'spoken' }) })
      else { hush.current?.(); hush.current = undefined }
    }
  }

  const held = useDictation(
    text => { if (now.current.phase === 'listening') dispatch({ type: 'heard', text }); else if (text !== '') latest.current.onDraft(text) },
    why => dispatch({ type: 'failed', why }),
  )
  dictation.current = held

  // The answer: whole once the turn is over and the page has it.
  const { history, live } = input
  useEffect(() => {
    if (now.current.phase !== 'answering') return
    if (live !== undefined && live !== null) { asked.current.began = true; return }
    const last = history.at(-1)
    if (asked.current.began && last?.role === 'assistant' && history.length > asked.current.length) return dispatch({ type: 'answered', text: last.partial === true ? '' : last.content })
    const began = asked.current.began
    const timer = window.setTimeout(() => dispatch(began ? { type: 'answered', text: '' } : { type: 'failed', why: `${latest.current.name} did not answer, so the live conversation stopped.` }), began ? ANSWER_SHOWS_MS : TURN_STARTS_MS)
    return () => window.clearTimeout(timer)
  }, [live, history, state.phase])

  // Listening means a recording is running: one that ended without a word to say starts again.
  useEffect(() => {
    if (state.phase === 'listening' && held.state === '' && held.error === '') held.begin()
  }, [state.phase, held.state, held.error])

  // Leaving the conversation ends it: nothing keeps talking. The dictation closes its own microphone.
  useEffect(() => () => { hush.current?.(); hush.current = undefined }, [])

  return {
    supported: held.supported,
    state,
    on: state.phase !== 'off',
    muted,
    voice: canSpeak(),
    toggle: () => dispatch({ type: now.current.phase === 'off' ? 'on' : 'off' }),
    setMuted: next => {
      quiet.current = next
      setMutedState(next)
      try { window.localStorage.setItem(MUTED, next ? '1' : '0') } catch { /* The choice then lasts for this window. */ }
      if (next && now.current.phase === 'speaking') { hush.current?.(); hush.current = undefined; dispatch({ type: 'spoken' }) }
    },
    asked: () => {
      if (now.current.phase === 'off') return
      asked.current = { length: latest.current.history.length, began: false }
      dispatch({ type: 'asked' })
    },
    dictation: held,
  }
}
