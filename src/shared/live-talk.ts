/**
 * A live conversation with Sparky, as rules and no browser: he listens, what the person said is sent, he answers,
 * the answer is spoken unless he is muted, and he listens again. It goes on until the person turns it off, until
 * a whole round passes with nothing heard, or until something fails. Nothing here touches a microphone or a voice:
 * each step says what should happen next, and the window does it.
 */
import { withoutAction } from './sparky-actions'

/** Where a live conversation stands. */
export type LivePhase = 'off' | 'listening' | 'answering' | 'speaking'

export interface LiveState {
  phase: LivePhase
  /** Why it stopped, when it stopped on its own. */
  note?: string
  /** It stopped because something went wrong, and the note says what: the page shows it as an error. */
  failed?: true
}

export type LiveEvent =
  /** The person turned it on or off. */
  | { type: 'on' }
  | { type: 'off' }
  /** A round of listening ended with these words; none when nothing was said. */
  | { type: 'heard'; text: string }
  /** The person sent something by hand while it was on. */
  | { type: 'asked' }
  /** The answer is whole; empty when it was stopped or never came. */
  | { type: 'answered'; text: string }
  /** The answer was said to the end. */
  | { type: 'spoken' }
  | { type: 'failed'; why: string }

/** What the window does after a step. */
export type LiveEffect =
  | { kind: 'listen' }
  | { kind: 'stop-listening' }
  | { kind: 'send'; text: string }
  | { kind: 'speak'; text: string }
  | { kind: 'hush' }

export const LIVE_OFF: LiveState = { phase: 'off' }

/** Said when a whole round of listening heard nothing. */
export const HEARD_NOTHING = 'Sparky heard nothing, so he stopped listening.'

/** The longest answer said out loud, in characters. The rest stays on the page. */
export const SPOKEN_LIMIT = 700

/**
 * One step of a live conversation.
 * @param muted - Sparky answers in text only.
 * @returns the state after the event and what the window does about it. An event that does not fit the state changes nothing.
 */
export function liveStep(state: LiveState, event: LiveEvent, muted: boolean): { state: LiveState; effects: LiveEffect[] } {
  const same = { state, effects: [] }
  if (event.type === 'off') return state.phase === 'off' ? { state: LIVE_OFF, effects: [] } : { state: LIVE_OFF, effects: [{ kind: 'stop-listening' }, { kind: 'hush' }] }
  if (event.type === 'failed') return state.phase === 'off' ? same : { state: { phase: 'off', note: event.why, failed: true }, effects: [{ kind: 'stop-listening' }, { kind: 'hush' }] }
  if (event.type === 'on') return state.phase === 'off' ? { state: { phase: 'listening' }, effects: [{ kind: 'listen' }] } : same
  if (state.phase === 'listening') {
    if (event.type === 'heard') {
      const text = event.text.trim()
      // A round with nothing in it ends the conversation: a microphone is never left open on a silent room.
      return text === '' ? { state: { phase: 'off', note: HEARD_NOTHING }, effects: [] } : { state: { phase: 'answering' }, effects: [{ kind: 'send', text }] }
    }
    if (event.type === 'asked') return { state: { phase: 'answering' }, effects: [{ kind: 'stop-listening' }] }
    return same
  }
  if (state.phase === 'answering' && event.type === 'answered') {
    const text = muted ? '' : speakable(event.text)
    return text === '' ? { state: { phase: 'listening' }, effects: [{ kind: 'listen' }] } : { state: { phase: 'speaking' }, effects: [{ kind: 'speak', text }] }
  }
  if (state.phase === 'speaking') {
    if (event.type === 'spoken') return { state: { phase: 'listening' }, effects: [{ kind: 'listen' }] }
    // The person wrote over him: he stops talking and answers that.
    if (event.type === 'asked') return { state: { phase: 'answering' }, effects: [{ kind: 'hush' }] }
  }
  return same
}

/**
 * An answer as it is said out loud: its words, without the marks a model writes around them, without code, and
 * without the line that proposes an action.
 * @returns what to say, cut at the end of a sentence when the answer is long; empty when there is nothing to say.
 */
export function speakable(answer: string): string {
  const plain = withoutAction(answer)
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[*-]\s+|\d+[.)]\s+)/gm, '')
    .replace(/[*_~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= SPOKEN_LIMIT) return plain
  const head = plain.slice(0, SPOKEN_LIMIT)
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '))
  return end > SPOKEN_LIMIT / 2 ? head.slice(0, end + 1) : head.slice(0, head.lastIndexOf(' ')).trim()
}

/** The languages the app hears and says. */
export type SpokenLanguage = 'en' | 'es'

const SPANISH_MARKS = /[\u00f1\u00e1\u00e9\u00ed\u00f3\u00fa\u00fc\u00bf\u00a1]/gi
const SPANISH_WORDS = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'que', 'de', 'del', 'y', 'en', 'es', 'por', 'para', 'con', 'se', 'lo', 'como', 'pero', 'su', 'al', 'te', 'tu', 'mi', 'me', 'si', 'ya', 'hay', 'esta', 'este', 'esto', 'puedo', 'puedes', 'quieres', 'tienes', 'hola', 'gracias', 'ahora', 'cuando', 'donde', 'porque', 'muy', 'mas', 'tambien', 'proyecto', 'tarea', 'tareas'])
const ENGLISH_WORDS = new Set(['the', 'and', 'is', 'are', 'you', 'to', 'of', 'in', 'it', 'that', 'this', 'for', 'with', 'on', 'can', 'what', 'do', 'your', 'have', 'not', 'i', 'we', 'will', 'would', 'here', 'there', 'when', 'how', 'be', 'was', 'or', 'if', 'from', 'by', 'project', 'task', 'tasks'])

/**
 * The language an answer is written in, so that a voice of that language says it: a Spanish answer in an English
 * voice cannot be understood. Told from its marks and its most common words; with nothing to go by it is English.
 */
export function spokenLanguage(text: string): SpokenLanguage {
  const marks = (text.match(SPANISH_MARKS) ?? []).length
  let spanish = marks * 2
  let english = 0
  // Without its accents a word is found as it is listed: "mas" for the word with its accent.
  for (const word of text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s']/g, ' ').split(/\s+/)) {
    if (SPANISH_WORDS.has(word)) spanish += 1
    else if (ENGLISH_WORDS.has(word)) english += 1
  }
  return spanish > english ? 'es' : 'en'
}

/** The answer in pieces a voice says one after another: whole sentences where they fit, and none longer than `longest`. */
export function spokenPieces(text: string, longest = 220): string[] {
  const pieces: string[] = []
  for (const sentence of text.match(/[^.!?]+[.!?]*\s*/g) ?? []) {
    // A sentence longer than a piece is cut at a space: a voice may stall on a very long one.
    let rest = sentence
    while (rest.length > longest) {
      const cut = rest.lastIndexOf(' ', longest)
      const at = cut > longest / 2 ? cut : longest
      pieces.push(rest.slice(0, at))
      rest = rest.slice(at)
    }
    const last = pieces.at(-1)
    if (last !== undefined && last.length + rest.length <= longest) pieces[pieces.length - 1] = last + rest
    else pieces.push(rest)
  }
  return pieces.map(piece => piece.trim()).filter(piece => piece !== '')
}

/** How long one piece may take to say before it is left behind: a voice that never says it ended does not hold the conversation. */
export function spokenLimitMs(piece: string): number {
  return 6000 + piece.length * 150
}

/** What the person reads while it is on. */
export function liveLine(state: LiveState, name: string): string {
  if (state.phase === 'listening') return `${name} is listening. Speak, then pause.`
  if (state.phase === 'answering') return `${name} is answering.`
  if (state.phase === 'speaking') return `${name} is speaking.`
  return state.note ?? ''
}
