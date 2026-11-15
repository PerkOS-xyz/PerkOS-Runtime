import { spokenPieces } from '../../../shared/live-talk'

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
  const finish = (): void => {
    if (stopped) return
    stopped = true
    saying = undefined
    onEnd()
  }
  const say = (index: number): void => {
    if (stopped) return
    const piece = pieces[index]
    if (piece === undefined || !canSpeak()) return finish()
    saying = new SpeechSynthesisUtterance(piece)
    saying.onend = () => say(index + 1)
    saying.onerror = finish
    window.speechSynthesis.speak(saying)
  }
  say(0)
  return () => {
    if (stopped) return
    stopped = true
    saying = undefined
    if (canSpeak()) window.speechSynthesis.cancel()
  }
}
