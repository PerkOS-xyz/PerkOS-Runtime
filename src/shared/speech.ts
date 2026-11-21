/** The speech models a person can choose between: the large one hears much better and needs the memory for it. */
export const SPEECH_MODEL_IDS = ['large', 'small'] as const
export type SpeechModelId = (typeof SPEECH_MODEL_IDS)[number]

/** One speech model as Settings shows it. */
export interface SpeechModelStatus {
  id: SpeechModelId
  label: string
  /** One sentence a person reads to choose. */
  about: string
  /** Who made it and under which license, shown beside it. */
  credit: string
  /** What it downloads, with the detector every model uses. */
  bytes: number
  installed: boolean
  /** How much of it is already on this computer: all of it once installed, a part after a download that stopped. */
  kept: number
}

/** What whoever was waiting for the model is told when the person paused its download. */
export const DOWNLOAD_PAUSED = 'The voice model download is paused. What arrived is kept, and it goes on from there.'

export interface SpeechStatus {
  /** Of the model in use. */
  installed: boolean
  bytes: number
  /** How far a download is, from the moment it is asked for until its files are here. */
  progress?: number
  /** The model in use: the one chosen, else the one this computer's memory allows. */
  model: SpeechModelId
  /** The person chose it; otherwise the computer's memory did. */
  chosen: boolean
  /** The model this computer's memory allows, which is not always the one in use: a small one already here stays. */
  fits: SpeechModelId
  models: SpeechModelStatus[]
}

export type MicrophonePermission = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'prompt' | 'unknown'

/** Desktop only. Audio never enters the API shared with linked computers. */
export interface SpeechApi {
  microphonePermission?(): Promise<MicrophonePermission>
  /** Download the model in use where it is missing, going on from what already arrived, and load it. */
  ready(): Promise<void>
  /** Stop a download that is running. What arrived stays, and the next `ready` goes on from there. */
  pause(): Promise<void>
  start(): Promise<string>
  pcm(id: string, samples: Float32Array): Promise<boolean>
  stop(id: string): Promise<string>
  cancel(id: string): Promise<void>
  status(): Promise<SpeechStatus>
  /** Use this model from the next dictation on. Its files download the first time it is used, or when Settings asks. */
  choose(model: string): Promise<void>
  remove(): Promise<void>
  /**
   * Leave a line in the app's journal about a step of a conversation by voice, so that what went wrong can be read
   * afterwards. It carries how long something was and how it ended, never the words heard or said.
   */
  note(step: string, detail?: Record<string, string | number | boolean>): Promise<void>
}

/** The steps of a conversation by voice the journal keeps. */
export const VOICE_STEPS = ['on', 'off', 'heard', 'sent', 'asked', 'answered', 'speak-start', 'speak-end', 'speak-error', 'speak-left-behind', 'spoken', 'failed'] as const
export type VoiceStep = typeof VOICE_STEPS[number]

/**
 * A step as the journal takes it: one of the known steps, with a few short values. Anything else is dropped, so
 * that a page cannot write what it likes into the journal.
 * @returns the step and its values, or nothing when the step is not one of them.
 */
export function voiceNote(step: unknown, detail: unknown): { step: VoiceStep; detail: Record<string, string | number | boolean> } | undefined {
  const known = VOICE_STEPS.find(each => each === step)
  if (known === undefined) return undefined
  const kept: Record<string, string | number | boolean> = {}
  if (typeof detail === 'object' && detail !== null && !Array.isArray(detail)) {
    for (const [key, value] of Object.entries(detail).slice(0, 8)) {
      if (!/^[a-z][A-Za-z]{0,23}$/.test(key)) continue
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value
      else if (typeof value === 'string') kept[key] = value.replace(/\s+/g, ' ').trim().slice(0, 80)
    }
  }
  return { step: known, detail: kept }
}

/** Keep arbitrary capture chunks aligned to the detector's 512-sample windows. */
export class PcmFrames {
  private pending = new Float32Array(0)
  push(samples: Float32Array): Float32Array[] {
    const joined = new Float32Array(this.pending.length + samples.length)
    joined.set(this.pending)
    joined.set(samples, this.pending.length)
    const frames: Float32Array[] = []
    let offset = 0
    for (; offset + 512 <= joined.length; offset += 512) frames.push(joined.slice(offset, offset + 512))
    this.pending = joined.slice(offset)
    return frames
  }
  flush(): Float32Array[] {
    if (this.pending.length === 0) return []
    const frame = new Float32Array(512)
    frame.set(this.pending)
    this.pending = new Float32Array(0)
    return [frame]
  }
}

export function allowsMicrophone(permission: string, ownWindow: boolean, requested: string, appUrl: string, mediaTypes: string[] = []): boolean {
  return permission === 'media' && ownWindow && requested === appUrl && mediaTypes.length > 0 && mediaTypes.every(type => type === 'audio')
}
