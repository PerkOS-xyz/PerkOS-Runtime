import { type SpokenLanguage, spokenLanguage, spokenLimitMs, spokenPieces } from '../../../shared/live-talk'

/** A voice of this computer, as far as choosing one goes. */
export interface VoiceChoice { name: string; lang: string; default?: boolean; localService?: boolean }

/**
 * The voice that says an answer in its language: one of the person's own region when there is one (a Spanish
 * speaker in Mexico hears a Mexican voice), else the system's default for that language, else the first one that
 * works without the network.
 * @param region - the system's language and region, such as "es-MX".
 * @returns the voice, or nothing when this computer has none for the language: the system then picks by the tag.
 */
export function voiceFor<T extends VoiceChoice>(language: SpokenLanguage, voices: readonly T[], region: string): T | undefined {
  const speaks = voices.filter(voice => voice.lang.toLowerCase().replace('_', '-').startsWith(language))
  const here = region.toLowerCase().replace('_', '-')
  return speaks.find(voice => voice.lang.toLowerCase().replace('_', '-') === here) ?? speaks.find(voice => voice.default === true) ?? speaks.find(voice => voice.localService === true) ?? speaks[0]
}

/** The tag a piece is said under when no voice was chosen for it. */
const TAG: Record<SpokenLanguage, string> = { en: 'en-US', es: 'es-ES' }

/** Whether this window can say words out loud. */
export function canSpeak(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}

/**
 * Say words out loud with the computer's own voice, in a voice of the language they are written in. Nothing
 * leaves this computer.
 * @param onEnd - called once when the last word was said, or when the voice failed. Not called when it is stopped.
 * @param onStep - told how the saying went (it started, ended, failed and why, or was left behind), for the journal.
 * @returns a function that stops it at once.
 */
export function speak(text: string, onEnd: () => void, onStep?: (step: 'speak-start' | 'speak-end' | 'speak-error' | 'speak-left-behind', detail: Record<string, string | number | boolean>) => void): () => void {
  const pieces = spokenPieces(text)
  const language = spokenLanguage(text)
  const began = Date.now()
  let started = false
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
    const voice = voiceFor(language, typeof window.speechSynthesis.getVoices === 'function' ? window.speechSynthesis.getVoices() : [], typeof navigator === 'undefined' ? '' : navigator.language)
    if (voice !== undefined) mine.voice = voice
    mine.lang = voice?.lang ?? TAG[language]
    // Each piece moves on once, by its end or by its time.
    const next = (): void => {
      if (saying !== mine) return
      if (index === pieces.length - 1) onStep?.('speak-end', { ms: Date.now() - began, pieces: pieces.length })
      say(index + 1)
    }
    mine.onstart = () => {
      if (started || saying !== mine) return
      started = true
      onStep?.('speak-start', { language, voice: voice?.name ?? 'the system picks', waitedMs: Date.now() - began })
    }
    mine.onend = next
    mine.onerror = event => {
      if (saying !== mine) return
      onStep?.('speak-error', { code: String((event as { error?: unknown } | undefined)?.error ?? 'unknown'), piece: index + 1, pieces: pieces.length })
      finish()
    }
    limit = setTimeout(() => {
      if (saying !== mine || stopped) return
      // Left behind: what it may still be saying is cut, and the rest is not said over it.
      onStep?.('speak-left-behind', { piece: index + 1, pieces: pieces.length, started })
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
