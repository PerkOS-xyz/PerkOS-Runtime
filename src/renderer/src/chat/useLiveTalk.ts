import { useEffect, useRef, useState } from 'react'
import type { ChatMessage } from '../../../shared/contract'
import { LIVE_OFF, type LiveEvent, type LiveState, liveStep } from '../../../shared/live-talk'
import type { VoiceStep } from '../../../shared/speech'
import { canSpeak, speak } from './speak'
import { type Dictation, useDictation } from './useDictation'
import { setVoiceMuted, voiceMuted } from './voice-settings'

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

/** What the core says when the person stopped an answer before it had any words. */
const STOPPED = 'Stopped.'

/** Whether an answer is on its way in this conversation. */
const answering = (live: unknown): boolean => live !== undefined && live !== null


/**
 * Leave a step of the conversation in the app's journal: how it went, never the words. A window with no journal
 * (a paired phone, an older app) keeps nothing, and a note that cannot be kept stops nothing.
 */
const note = (step: VoiceStep, detail: Record<string, string | number | boolean> = {}): void => {
  try { void Promise.resolve(window.runtimeSpeech?.note?.(step, detail)).catch(() => undefined) } catch { /* The conversation goes on. */ }
}

/** How long a finished turn may take to show its answer, and an unanswered message to start one. */
const ANSWER_SHOWS_MS = 3000
const TURN_STARTS_MS = 20_000

/**
 * @param input.notice - what went wrong in this conversation, when something did.
 * @param input.onSend - sends what the person said.
 * @param input.onDraft - what was dictated while no live conversation is on: it goes in the box, never sent.
 */
export function useLiveTalk(input: { name: string; history: ChatMessage[]; live: unknown; completed?: ChatMessage | undefined; notice?: string | undefined; onSend: (text: string) => void; onSpokenSend?: ((text: string, answerId: string | undefined) => string | undefined) | undefined; onDraft: (text: string) => void }): LiveTalk {
  const [state, setState] = useState<LiveState>(LIVE_OFF)
  const [muted, setMutedState] = useState(voiceMuted)
  const now = useRef<LiveState>(LIVE_OFF)
  const quiet = useRef(muted)
  const hush = useRef<(() => void) | undefined>(undefined)
  const latest = useRef(input)
  latest.current = input
  // The turn this conversation waits for: how long the history was when it was asked, and whether it began.
  const asked = useRef({ length: 0, began: false })
  const answeredId = useRef<string | undefined>(undefined)
  const directAnswerId = useRef<string | undefined>(undefined)
  const dictation = useRef<Dictation | undefined>(undefined)
  // The last notice this conversation saw, to tell a new one from one that was already there.
  const noticed = useRef<string | undefined>(input.notice)
  const seenAnswer = useRef(input.completed)

  const dispatch = (event: LiveEvent): void => {
    const from = now.current.phase
    const step = liveStep(now.current, event, quiet.current || !canSpeak())
    now.current = step.state
    setState(step.state)
    // What happened, for the journal: a conversation that went wrong can be read afterwards.
    const to = step.state.phase
    if (event.type === 'on') note('on', { from, to, muted: quiet.current, voice: canSpeak() })
    // 'asked' is how he is hushed half way through an answer: without it the journal would show a saying that never ended.
    else if (event.type === 'off' || event.type === 'spoken' || event.type === 'asked') note(event.type, { from, to })
    else if (event.type === 'heard') note('heard', { from, to, chars: event.text.trim().length })
    else if (event.type === 'answered') note('answered', { from, to, chars: event.text.length, says: step.effects.some(effect => effect.kind === 'speak') })
    else if (event.type === 'failed') note('failed', { from, to, why: event.why })
    for (const effect of step.effects) {
      if (effect.kind === 'listen') dictation.current?.begin()
      else if (effect.kind === 'stop-listening') dictation.current?.cancel()
      else if (effect.kind === 'send') {
        asked.current = { length: latest.current.history.length, began: false }
        note('sent', { chars: effect.text.length })
        directAnswerId.current = latest.current.onSpokenSend?.(effect.text, answeredId.current)
        if (directAnswerId.current === undefined) latest.current.onSend(effect.text)
        answeredId.current = undefined
      } else if (effect.kind === 'speak') hush.current = speak(effect.text, () => { hush.current = undefined; dispatch({ type: 'spoken' }) }, note)
      else { hush.current?.(); hush.current = undefined }
    }
  }

  const held = useDictation(
    text => {
      // Sent only while he listens and nothing is being answered: the box itself refuses to send into a running answer.
      if (now.current.phase === 'listening' && !answering(latest.current.live)) dispatch({ type: 'heard', text })
      else if (text !== '') latest.current.onDraft(text)
    },
    why => dispatch({ type: 'failed', why }),
  )
  dictation.current = held

  // The answer: whole once the turn is over and the page has it.
  const { history, live, completed, notice } = input
  useEffect(() => {
    const phase = now.current.phase
    const newAnswer = completed !== undefined && completed !== seenAnswer.current
    if (!answering(live)) seenAnswer.current = completed
    // Something new went wrong in this conversation, whatever he was doing. A notice that was already showing when
    // the conversation was turned on is old news and ends nothing.
    const news = notice !== undefined && notice !== noticed.current
    noticed.current = notice
    if (news && phase !== 'off') {
      // The person stopped the answer: not a failure. He listens again, as after an answer stopped half way.
      if (notice !== STOPPED) return dispatch({ type: 'failed', why: `${latest.current.name} could not answer, so the live conversation stopped.` })
      if (phase === 'answering') return dispatch({ type: 'answered', text: '' })
    }
    // An answer that began some other way while he listens or speaks (a quick start, another window): the microphone
    // closes, he stops talking, and that answer is the one he waits for.
    if (answering(live) && (phase === 'listening' || phase === 'speaking')) {
      asked.current = { length: history.length, began: true }
      return dispatch({ type: 'asked' })
    }
    if (phase !== 'answering') return
    if (directAnswerId.current !== undefined) {
      const result = history.find(message => message.id === directAnswerId.current)
      if (result !== undefined) {
        directAnswerId.current = undefined
        dispatch({ type: 'answered', text: result.content })
      }
      return
    }
    if (answering(live)) { asked.current.began = true; return }
    if (newAnswer) {
      answeredId.current = completed.partial === true ? undefined : completed.id
      return dispatch({ type: 'answered', text: completed.partial === true ? '' : completed.content })
    }
    const last = history.at(-1)
    if (asked.current.began && last?.role === 'assistant' && history.length > asked.current.length) {
      answeredId.current = last.partial === true ? undefined : last.id
      return dispatch({ type: 'answered', text: last.partial === true ? '' : last.content })
    }
    const began = asked.current.began
    const timer = window.setTimeout(() => dispatch(began ? { type: 'answered', text: '' } : { type: 'failed', why: `${latest.current.name} did not answer, so the live conversation stopped.` }), began ? ANSWER_SHOWS_MS : TURN_STARTS_MS)
    return () => window.clearTimeout(timer)
  }, [live, completed, history, notice, state.phase])

  // Listening means a recording is running: one that ended without a word to say starts again.
  useEffect(() => {
    if (state.phase === 'listening' && held.state === '' && held.error === '') held.begin()
  }, [state.phase, held.state, held.error])

  // One microphone for the whole conversation: it stays open between turns, so the first words of a turn are not
  // lost while one opens, and it closes when the conversation ends, however it ends.
  useEffect(() => { held.keep(state.phase !== 'off') }, [state.phase])

  // Leaving the conversation ends it: nothing keeps talking. The dictation closes its own microphone.
  useEffect(() => () => {
    if (now.current.phase !== 'off') note('off', { from: now.current.phase, to: 'off', left: true })
    hush.current?.(); hush.current = undefined
  }, [])

  return {
    supported: held.supported,
    state,
    on: state.phase !== 'off',
    muted,
    voice: canSpeak(),
    toggle: () => {
      // Not turned on in the middle of an answer: he would hear words meant for a turn he did not start.
      if (now.current.phase === 'off' && answering(latest.current.live)) return
      answeredId.current = undefined
      directAnswerId.current = undefined
      dispatch({ type: now.current.phase === 'off' ? 'on' : 'off' })
    },
    setMuted: next => {
      quiet.current = next
      setMutedState(next)
      setVoiceMuted(next)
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
