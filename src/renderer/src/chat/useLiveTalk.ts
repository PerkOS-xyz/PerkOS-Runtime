import { proposalDecision } from '../../../shared/sparky-proposal-text'
import { isSparkyAnswer } from '../../../shared/sparky-status'
import { useEffect, useRef, useState } from 'react'
import type { ChatMessage } from '../../../shared/contract'
import { LIVE_OFF, type LiveEvent, type LiveState, liveStep, spokenLanguage } from '../../../shared/live-talk'
import type { VoiceStep } from '../../../shared/speech'
import { useOnDevice } from '../remote/device'
import { canSpeak, speak } from './speak'
import { type Dictation, useDictation } from './useDictation'
import { microphonePermission, setVoiceLive, setVoiceMuted, voiceLive, voiceMuted } from './voice-settings'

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
let stopListeningChat: (() => void) | undefined
let latestStart = 0

/**
 * @param input.notice - what went wrong in this conversation, when something did.
 * @param input.onSend - sends what the person said.
 * @param input.onDraft - what was dictated while no live conversation is on: it goes in the box, never sent.
 */
export function useLiveTalk(input: { name: string; history: ChatMessage[]; live: unknown; completed?: ChatMessage | undefined; notice?: string | undefined; onSend: (text: string) => void; onSpokenSend?: ((text: string, proposalId: string) => string | undefined) | undefined; onDraft: (text: string) => void }): LiveTalk {
  const [state, setState] = useState<LiveState>(LIVE_OFF)
  const [muted, setMutedState] = useState(voiceMuted)
  const onDevice = useOnDevice()
  const releaseChat = useRef<(() => void) | undefined>(undefined)
  const now = useRef<LiveState>(LIVE_OFF)
  const quiet = useRef(muted)
  const hush = useRef<(() => void) | undefined>(undefined)
  const latest = useRef(input)
  latest.current = input
  // The turn this conversation waits for: how long the history was when it was asked, and whether it began.
  const asked = useRef({ length: 0, began: false })
  const proposalId = useRef<string | undefined>(undefined)
  const directAnswerId = useRef<string | undefined>(undefined)
  const dictation = useRef<Dictation | undefined>(undefined)
  // The last notice this conversation saw, to tell a new one from one that was already there.
  const noticed = useRef<string | undefined>(input.notice)
  const seenAnswer = useRef(input.completed)

  const dispatch = (event: LiveEvent): void => {
    if (event.type === 'off' || event.type === 'asked' || event.type === 'failed') proposalId.current = undefined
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
        const id = proposalId.current
        proposalId.current = undefined
        if (id === undefined || proposalDecision(effect.text) === undefined) latest.current.onSend(effect.text)
        else {
          directAnswerId.current = latest.current.onSpokenSend?.(effect.text, id)
          if (directAnswerId.current === undefined) dispatch({ type: 'off' })
        }
      } else if (effect.kind === 'speak') {
        const proposal = proposalId.current !== undefined
        if (proposal) {
          // Discard the old recording and audio port before playing the confirmation question.
          dictation.current?.cancel()
          dictation.current?.keep(false)
        }
        hush.current = speak(effect.text, () => {
          hush.current = undefined
          dispatch(proposal && proposalId.current === undefined ? { type: 'off' } : { type: 'spoken' })
        }, (step, detail) => {
          if (proposal && (step === 'speak-error' || step === 'speak-left-behind')) proposalId.current = undefined
          note(step, detail)
        })
      } else { hush.current?.(); hush.current = undefined }
    }
  }

  const held = useDictation(
    text => {
      // Sent only while he listens and nothing is being answered: the box itself refuses to send into a running answer.
      if (now.current.phase === 'listening' && !answering(latest.current.live)) dispatch({ type: 'heard', text })
      else if (now.current.phase !== 'speaking' && text !== '') latest.current.onDraft(text)
    },
    why => dispatch({ type: 'failed', why }),
  )
  dictation.current = held

  const start = (): void => {
    stopListeningChat?.()
    stopListeningChat = releaseChat.current = () => {
      if (now.current.phase !== 'off') dispatch({ type: 'off' })
      dictation.current?.keep(false)
    }
    dispatch({ type: 'on' })
  }

  useEffect(() => {
    if (onDevice || !held.supported || window.runtimeSpeech === undefined || !voiceLive()) return
    const request = ++latestStart
    let left = false
    void microphonePermission().then(permission => {
      if (!left && request === latestStart && permission === 'granted' && voiceLive()
        && now.current.phase === 'off' && !answering(latest.current.live)) start()
    })
    return () => { left = true }
  }, [onDevice, held.supported])

  const answer = (message: ChatMessage): void => {
    const card = message.card
    if (message.partial !== true && message.id !== undefined && card?.kind === 'proposal' && card.available && !card.buttonOnly && latest.current.onSpokenSend !== undefined) {
      if (quiet.current || !canSpeak()) return dispatch({ type: 'off' })
      proposalId.current = message.id
      const request = latest.current.history.findLast(item => item.role === 'user')?.content ?? ''
      const language = spokenLanguage(card.intro, spokenLanguage(request))
      const label = card.rows.map(row => row.label.charAt(0).toLowerCase() + row.label.slice(1)).join(' and ')
        .replace(/[.!?]+/g, ' ').replace(/\s+/g, ' ').trim()
      const question = language === 'es' ? '¿Confirmas los cambios de la tarjeta?'
        : label !== '' && label.length <= 110 ? 'Should I ' + label + '?'
        : 'Should I make the changes on the proposal card?'
      return dispatch({ type: 'answered', text: question })
    }
    dispatch({ type: 'answered', text: message.partial === true ? '' : message.content })
  }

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
    if (newAnswer) return answer(completed)
    const last = history.slice(asked.current.length).findLast(message => message.role === 'assistant' && isSparkyAnswer(message.card))
    if (asked.current.began && last !== undefined) return answer(last)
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
    if (stopListeningChat === releaseChat.current) stopListeningChat = undefined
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
      latestStart += 1
      directAnswerId.current = undefined
      const on = now.current.phase === 'off'
      setVoiceLive(on)
      if (on) start()
      else dispatch({ type: 'off' })
    },
    setMuted: next => {
      quiet.current = next
      setMutedState(next)
      setVoiceMuted(next)
      if (next && proposalId.current !== undefined) return dispatch({ type: 'off' })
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
