/** Desktop only. Audio never enters the API shared with linked computers. */
export interface SpeechApi {
  ready(): Promise<void>
  start(): Promise<string>
  pcm(id: string, samples: Float32Array): Promise<boolean>
  stop(id: string): Promise<string>
  cancel(id: string): Promise<void>
  status(): Promise<{ installed: boolean; bytes: number; progress?: number }>
  remove(): Promise<void>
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
