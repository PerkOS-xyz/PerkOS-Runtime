import type { SpokenLanguage } from '../../../shared/live-talk'
import type { MicrophonePermission } from '../../../shared/speech'

function readChoice(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}

function saveChoice(key: string, value: string): void {
  try { window.localStorage.setItem(key, value) } catch { /* Storage is unavailable. */ }
}

const MICROPHONE = 'perkos.voice.microphone'
const LIVE = 'perkos.voice.live'
const voiceKey = (language: SpokenLanguage) => `perkos.voice.output.${language}`
export const voiceLive = (): boolean => readChoice(LIVE) !== '0'
export function setVoiceLive(on: boolean): void {
  saveChoice(LIVE, on ? '1' : '0')
  window.dispatchEvent(new Event(LIVE))
}

export function watchVoiceLive(update: () => void): () => void {
  const changed = (event: StorageEvent): void => { if (event.key === LIVE || event.key === null) update() }
  window.addEventListener(LIVE, update)
  window.addEventListener('storage', changed)
  return () => {
    window.removeEventListener(LIVE, update)
    window.removeEventListener('storage', changed)
  }
}

export const microphoneChoice = (): string => readChoice(MICROPHONE) ?? ''
export const setMicrophoneChoice = (id: string): void => saveChoice(MICROPHONE, id)
export const savedVoice = (language: SpokenLanguage): string | null => readChoice(voiceKey(language))
export const setSavedVoice = (language: SpokenLanguage, id: string): void => saveChoice(voiceKey(language), id)

export const SYSTEM_MIC = 'System default microphone'
export const MIC_FALLBACK = 'The selected microphone is unavailable. Using the system default microphone.'
export const MIC_ACCESS_HELP = 'Allow microphone access for PerkOS in your system privacy settings, then reopen the app.'

export async function microphonePermission(): Promise<MicrophonePermission> {
  try {
    const native = await window.runtimeSpeech?.microphonePermission?.()
    if (native && native !== 'unknown') return native
    const permission = await navigator.permissions?.query({ name: 'microphone' as PermissionName })
    return permission?.state ?? 'unknown'
  } catch { return 'unknown' }
}

export async function openMicrophone(id: string): Promise<{ stream: MediaStream; fallback: boolean }> {
  const audio = { channelCount: 1, sampleRate: 16000, echoCancellation: true }
  const devices = navigator.mediaDevices
  if (id) {
    try {
      return { stream: await devices.getUserMedia({ audio: { ...audio, deviceId: { exact: id } }, video: false }), fallback: false }
    } catch (error) {
      if (!(error instanceof DOMException) || !['NotFoundError', 'OverconstrainedError'].includes(error.name)) throw error
    }
  }
  return { stream: await devices.getUserMedia({ audio, video: false }), fallback: Boolean(id) }
}

export const voiceMatches = (language: SpokenLanguage, lang: string): boolean => lang.toLowerCase().split(/[-_]/)[0] === language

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
