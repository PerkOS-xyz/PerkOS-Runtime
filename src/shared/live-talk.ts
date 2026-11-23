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
  /** The person pressed the microphone to start Live, or the conversation ended. */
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

/** Letters only Spanish writes among the two languages, and the marks that open a question or an exclamation in it. */
const SPANISH_LETTERS = /[\u00f1\u00e1\u00e9\u00ed\u00f3\u00fa\u00fc]/gi
const SPANISH_OPENERS = /[\u00bf\u00a1]/g
// The small words of each language, which an answer of any length is made of. Words both languages use ("no", "me",
// "a") are in neither list.
const SPANISH_WORDS = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'que', 'de', 'del', 'al', 'y', 'en', 'es', 'son', 'era', 'fue', 'ser', 'estar', 'esta', 'este', 'esto', 'estan', 'estoy', 'eso', 'esa', 'ese', 'por', 'para', 'con', 'sin', 'se', 'lo', 'le', 'les', 'su', 'sus', 'tu', 'tus', 'mi', 'mis', 'te', 'nos', 'si', 'ya', 'hay', 'como', 'pero', 'porque', 'cuando', 'donde', 'cual', 'cuales', 'quien', 'muy', 'mas', 'tambien', 'tengo', 'tiene', 'tienes', 'tienen', 'puedo', 'puedes', 'puede', 'quiero', 'quieres', 'hola', 'gracias', 'ahora', 'hoy', 'aqui', 'uno', 'dos', 'tres', 'listo', 'claro', 'hecho', 'vale', 'bien', 'bueno', 'buenos', 'buenas', 'dime', 'abre', 'entendido', 'proyecto', 'proyectos', 'tarea', 'tareas'])
const ENGLISH_WORDS = new Set(['the', 'and', 'is', 'are', 'was', 'were', 'be', 'been', 'am', 'you', 'your', 'to', 'of', 'in', 'it', 'its', 'that', 'this', 'these', 'those', 'for', 'with', 'on', 'at', 'by', 'from', 'can', 'could', 'will', 'would', 'should', 'do', 'does', 'did', 'have', 'has', 'had', 'not', 'i', 'we', 'they', 'he', 'she', 'my', 'our', 'an', 'or', 'if', 'so', 'but', 'what', 'when', 'where', 'which', 'who', 'how', 'why', 'here', 'there', 'about', 'as', 'all', 'any', 'more', 'one', 'two', 'three', 'let', 'just', 'yes', 'new', 'open', 'opened', 'added', 'asked', 'named', 'creating', 'done', 'project', 'projects', 'task', 'tasks'])

/**
 * The language an answer is written in, so that a voice of that language says it: a Spanish answer in an English
 * voice cannot be understood. Told from its small words above all; a letter only Spanish writes counts as one
 * word (a name such as Jose with its accent does not make an English answer Spanish), and an opening question or
 * exclamation mark, which only Spanish has, as two.
 * @param otherwise - the language when nothing tells, or both tell the same: the one the talk was in.
 */
export function spokenLanguage(text: string, otherwise: SpokenLanguage = 'en'): SpokenLanguage {
  // Whole letters first: an accent written as its own mark is the same letter.
  const whole = text.normalize('NFC')
  let spanish = (whole.match(SPANISH_LETTERS) ?? []).length + (whole.match(SPANISH_OPENERS) ?? []).length * 2
  let english = 0
  // Without its accents a word is found as it is listed ("mas" for the word with its accent), and a contraction
  // gives its first word: "I've" is "I".
  for (const word of whole.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s]/g, ' ').split(/\s+/)) {
    if (SPANISH_WORDS.has(word)) spanish += 1
    else if (ENGLISH_WORDS.has(word)) english += 1
  }
  return spanish === english ? otherwise : spanish > english ? 'es' : 'en'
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

/** Why an answer is not said out loud: the person turned the voice off, or this computer has none. */
export type Unspoken = 'muted' | 'no-voice'

/**
 * What the person reads while it is on.
 * @param unspoken - why his answers are not said out loud, when they are not: the line says so, since an answer
 *   nobody hears looks like a voice that failed.
 */
export function liveLine(state: LiveState, name: string, unspoken?: Unspoken): string {
  const quiet = unspoken === 'muted' ? ` Voice off: ${name} answers in text.` : unspoken === 'no-voice' ? ` This computer has no voice, so ${name} answers in text.` : ''
  if (state.phase === 'listening') return `${name} is listening. Speak, then pause.${quiet}`
  if (state.phase === 'answering') return `${name} is answering.${quiet}`
  if (state.phase === 'speaking') return `${name} is speaking.`
  return state.note ?? ''
}
