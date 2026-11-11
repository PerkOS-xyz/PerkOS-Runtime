declare module 'sherpa-onnx-node' {
  export class Vad {
    constructor(config: object, seconds: number)
    acceptWaveform(samples: Float32Array): void
    isEmpty(): boolean
    isDetected(): boolean
    front(copy?: boolean): { start: number; samples: Float32Array }
    pop(): void
    flush(): void
  }
  export class OfflineRecognizer {
    static createAsync(config: object): Promise<OfflineRecognizer>
    createStream(): { acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void }
    decodeAsync(stream: ReturnType<OfflineRecognizer['createStream']>): Promise<{ text: string }>
  }
}
