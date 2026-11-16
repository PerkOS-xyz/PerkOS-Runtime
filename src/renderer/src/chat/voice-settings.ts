/**
 * What the person chose about Sparky's voice, kept in this window: whether he answers out loud. The conversation
 * reads and writes it here, and so will Settings.
 */
const MUTED = 'perkos.live-talk.muted'

/** @returns whether Sparky answers in text only. */
export function voiceMuted(): boolean {
  try { return window.localStorage.getItem(MUTED) === '1' } catch { return false }
}

export function setVoiceMuted(muted: boolean): void {
  // Where nothing can be kept, the choice lasts for this window.
  try { window.localStorage.setItem(MUTED, muted ? '1' : '0') } catch { /* Not kept. */ }
}
