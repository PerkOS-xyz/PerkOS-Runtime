import { type SpokenLanguage, spokenLanguage, spokenLimitMs, spokenPieces } from '../../../shared/live-talk'

import { savedVoice, voiceMatches } from './voice-settings'

/** A voice of this computer, as far as choosing one goes. */
export interface VoiceChoice { voiceURI?: string; name: string; lang: string; default?: boolean; localService?: boolean }

/** The plain, natural voices of each language by name, best first: a system also lists novelty and robotic ones. */
const NATURAL: Record<SpokenLanguage, readonly string[]> = {
  en: ['samantha', 'alex', 'ava', 'allison', 'susan', 'tom', 'daniel', 'karen', 'moira', 'tessa', 'rishi'],
  es: ['paulina', 'juan', 'angelica', 'monica', 'jorge', 'marisol', 'diego'],
}
/** Spanish as Spain speaks it: chosen first only on a computer set to Spain. */
const OF_SPAIN = ['monica', 'jorge', 'marisol', 'diego']

/** A voice's own name as it is compared: "Monica" for the name with its accent, and for "Monica (Enhanced)". */
const plainName = (name: string): string => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s*\(.*$/, '').trim().toLowerCase()

/**
 * The voice that says an answer in its language. The system's own default when it speaks that language, since the
 * person chose it. Else a natural voice known by name, one of Spain first only on a computer set to Spain. Else
 * one of the person's region, one that works without the network, or the first there is.
 * @param region - the system's language and region, such as "es-MX".
 * @returns the voice, or nothing when this computer has none for the language: the system then picks by the tag.
 */
export function voiceFor<T extends VoiceChoice>(language: SpokenLanguage, voices: readonly T[], region: string): T | undefined {
  const tag = (value: string): string => value.toLowerCase().replace('_', '-')
  const speaks = voices.filter(voice => voiceMatches(language, voice.lang))
  const here = tag(region)
  const spain = here.endsWith('-es')
  const names = language === 'es' ? [...NATURAL.es].sort((a, b) => Number(OF_SPAIN.includes(a) !== spain) - Number(OF_SPAIN.includes(b) !== spain)) : NATURAL[language]
  const natural = names.map(name => speaks.find(voice => plainName(voice.name) === name)).find(voice => voice !== undefined)
  return speaks.find(voice => voice.default === true) ?? natural ?? speaks.find(voice => tag(voice.lang) === here) ?? speaks.find(voice => voice.localService === true) ?? speaks[0]
}

export function selectedVoice<T extends VoiceChoice>(language: SpokenLanguage, voices: readonly T[], region: string): T | undefined {
  const saved = savedVoice(language)
  if (saved === null || saved === 'automatic') return voiceFor(language, voices, region)
  return (saved ? voices.find(voice => voice.localService && voice.voiceURI === saved && voiceMatches(language, voice.lang)) : undefined)
    ?? voices.find(voice => voice.default && voiceMatches(language, voice.lang))
}

/** The tag a piece is said under when no voice was chosen for it. */
const TAG: Record<SpokenLanguage, string> = { en: 'en-US', es: 'es-MX' }

/** The language of the last thing said, for an answer too short to tell by itself: "Listo." after a talk in Spanish. */
let lastSaid: SpokenLanguage = 'en'

/** Whether this window can say words out loud. */
export function canSpeak(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}

/**
 * Say words out loud with the computer's own voice, in a voice of the language they are written in. Nothing
 * leaves this computer.
 * @param onEnd - called once when the last word was said, or when the voice failed. Not called when it is stopped.
 * @param onStep - told how the saying went (it started, ended, failed and why, or was left behind), for the journal.
 * @param as - the language to say it in, for words that are not part of a talk, such as a sample: the language is
 *   not told from the words, and the next short answer of a talk does not follow it.
 * @returns a function that stops it at once.
 */
export function speak(text: string, onEnd: () => void, onStep?: (step: 'speak-start' | 'speak-end' | 'speak-error' | 'speak-left-behind', detail: Record<string, string | number | boolean>) => void, as?: SpokenLanguage): () => void {
  const pieces = spokenPieces(text)
  const language = as ?? spokenLanguage(text, lastSaid)
  if (as === undefined) lastSaid = language
  const began = Date.now()
  let started = false
  // Telling how it went never stops the saying: a journal that fails is not the voice's problem.
  const tell: NonNullable<typeof onStep> = (step, detail) => { try { onStep?.(step, detail) } catch { /* The saying goes on. */ } }
  let stopped = false
  // Kept here so the piece being said is not collected before it ends.
  let saying: SpeechSynthesisUtterance | undefined
  // A voice that never says a piece ended, or failed, is not waited for beyond the time the piece could take.
  let limit: ReturnType<typeof setTimeout> | undefined
  const finish = (): void => {
    if (stopped) return
    stopped = true
    saying = undefined
    clearTimeout(limit)
    onEnd()
  }
  const say = (index: number): void => {
    if (stopped) return
    clearTimeout(limit)
    const piece = pieces[index]
    if (piece === undefined || !canSpeak()) return finish()
    const mine = new SpeechSynthesisUtterance(piece)
    saying = mine
    // The voices arrive a moment after the window opens: each piece looks again, and the tag stands in until then.
    const voice = selectedVoice(language, typeof window.speechSynthesis.getVoices === 'function' ? window.speechSynthesis.getVoices() : [], typeof navigator === 'undefined' ? '' : navigator.language)
    if (voice !== undefined) mine.voice = voice
    mine.lang = voice?.lang ?? TAG[language]
    // Each piece moves on once, by its end or by its time.
    const next = (): void => {
      if (saying !== mine) return
      if (index === pieces.length - 1) tell('speak-end', { ms: Date.now() - began, pieces: pieces.length })
      say(index + 1)
    }
    mine.onstart = () => {
      if (started || saying !== mine) return
      started = true
      tell('speak-start', { language, voice: voice?.name ?? 'the system picks', waitedMs: Date.now() - began })
    }
    mine.onend = next
    mine.onerror = event => {
      if (saying !== mine) return
      tell('speak-error', { code: String((event as { error?: unknown } | undefined)?.error ?? 'unknown'), piece: index + 1, pieces: pieces.length })
      finish()
    }
    limit = setTimeout(() => {
      if (saying !== mine || stopped) return
      // Left behind: what it may still be saying is cut, and the rest is not said over it.
      tell('speak-left-behind', { piece: index + 1, pieces: pieces.length, started })
      window.speechSynthesis.cancel()
      finish()
    }, spokenLimitMs(piece))
    window.speechSynthesis.speak(mine)
  }
  say(0)
  return () => {
    if (stopped) return
    stopped = true
    saying = undefined
    clearTimeout(limit)
    if (canSpeak()) window.speechSynthesis.cancel()
  }
}
