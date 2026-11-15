import { spokenLimitMs, spokenPieces } from '../../../shared/live-talk'

/** Whether this window can say words out loud. */
export function canSpeak(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}

/**
 * Say words out loud with the computer's own voice. Nothing leaves this computer.
 * @param onEnd - called once when the last word was said, or when the voice failed. Not called when it is stopped.
 * @returns a function that stops it at once.
 */
export function speak(text: string, onEnd: () => void): () => void {
  const pieces = spokenPieces(text)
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
    // Each piece moves on once, by its end or by its time.
    const next = (): void => { if (saying === mine) say(index + 1) }
    mine.onend = next
    mine.onerror = finish
    limit = setTimeout(() => {
      if (saying !== mine || stopped) return
      // Left behind: what it may still be saying is cut, and the rest is not said over it.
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
