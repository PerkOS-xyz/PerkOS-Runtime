import type { OfflineRecognizer, Vad } from 'sherpa-onnx-node'
import { PERKOS_API } from '../shared/perkos-addresses'
import { PcmFrames, SPEECH_MODEL_IDS, type SpeechModelId } from '../shared/speech'

/** Where PerkOS serves these files itself. Each file is asked for here first, then at its publisher's own address. */
export const OUR_VOICE_FILES = `${PERKOS_API}/downloads/voice`

const base = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/65176e2deb88badc814a94058666cadccc29b61c'
/** The small model and the detector that tells when someone speaks. The detector is the last of them. */
export const SPEECH_FILES = [
  { name: 'tiny-encoder.int8.onnx', url: `${base}/tiny-encoder.int8.onnx`, ours: `${OUR_VOICE_FILES}/whisper-tiny-int8/tiny-encoder.int8.onnx`, sha256: 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434', bytes: 12937772 },
  { name: 'tiny-decoder.int8.onnx', url: `${base}/tiny-decoder.int8.onnx`, ours: `${OUR_VOICE_FILES}/whisper-tiny-int8/tiny-decoder.int8.onnx`, sha256: 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925', bytes: 89855401 },
  { name: 'tiny-tokens.txt', url: `${base}/tiny-tokens.txt`, ours: `${OUR_VOICE_FILES}/whisper-tiny-int8/tiny-tokens.txt`, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', bytes: 816730 },
  { name: 'silero_vad.onnx', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx', ours: `${OUR_VOICE_FILES}/silero-vad/silero_vad.onnx`, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6', bytes: 643854 },
] as const

const large = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8'
/** The large model: made only to turn speech into text, in 25 European languages, and it tells which one by itself. */
export const LARGE_SPEECH_FILES = [
  { name: 'encoder.int8.onnx', url: `${large}/encoder.int8.onnx`, ours: `${OUR_VOICE_FILES}/parakeet-tdt-0.6b-v3-int8/encoder.int8.onnx`, sha256: '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479', bytes: 652282294 },
  { name: 'decoder.int8.onnx', url: `${large}/decoder.int8.onnx`, ours: `${OUR_VOICE_FILES}/parakeet-tdt-0.6b-v3-int8/decoder.int8.onnx`, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5', bytes: 11845274 },
  { name: 'joiner.int8.onnx', url: `${large}/joiner.int8.onnx`, ours: `${OUR_VOICE_FILES}/parakeet-tdt-0.6b-v3-int8/joiner.int8.onnx`, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98', bytes: 6355277 },
  { name: 'tokens.txt', url: `${large}/tokens.txt`, ours: `${OUR_VOICE_FILES}/parakeet-tdt-0.6b-v3-int8/tokens.txt`, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d', bytes: 93939 },
] as const

/** One file of a speech model, with the two places that serve it. */
export type SpeechFile = (typeof SPEECH_FILES)[number] | (typeof LARGE_SPEECH_FILES)[number]

/** The memory a computer needs before the large model is the one it starts with: it holds about 1 GB while it listens. */
export const LARGE_MODEL_MEMORY_GB = 16

export interface SpeechModel {
  id: SpeechModelId
  label: string
  /** One sentence a person reads to choose. */
  about: string
  /** Who made it and under which license: the large one's license asks for the credit. */
  credit: string
  /** The folder, under the speech folder, its files are kept in; empty for the folder itself. */
  folder: string
  files: readonly SpeechFile[]
}

/** The detector, used with every model. */
export const DETECTOR_FILE = SPEECH_FILES[3]

export const SPEECH_MODELS: Readonly<Record<SpeechModelId, SpeechModel>> = {
  large: { id: 'large', label: 'Large', about: 'Understands much better, in English, Spanish and 23 more languages, and tells which one is spoken. Uses about 1 GB of memory while it listens.', credit: 'Parakeet TDT 0.6b v3 by NVIDIA, CC BY 4.0', folder: 'large', files: LARGE_SPEECH_FILES },
  // Its files stay where every earlier version of the app put them, so nothing is downloaded twice.
  small: { id: 'small', label: 'Small', about: 'For a computer with little memory. It misses words, most of all in short sentences.', credit: 'Whisper tiny by OpenAI, MIT', folder: '', files: SPEECH_FILES.slice(0, 3) },
}

/**
 * The speech model a computer's memory allows.
 * @param memoryGb - the computer's memory. Rounded: a computer sold with 16 GB often reports a little less, the
 *   rest being held by its hardware.
 */
export function speechModelThatFits(memoryGb: number): SpeechModelId {
  return Math.round(memoryGb) >= LARGE_MODEL_MEMORY_GB ? 'large' : 'small'
}

/**
 * The speech model a computer uses: the one the person chose; else the one its memory allows. A computer that
 * already has the small model and not the large one goes on with the small one until the person chooses: dictation
 * that worked yesterday does not wait for a large download nobody asked for, and does not stop working offline.
 * @param chosen - what the person chose in Settings, as it was kept; anything else counts as no choice.
 * @param installed - the models whose files are all on this computer.
 */
export function speechModelFor(memoryGb: number, chosen?: unknown, installed: readonly SpeechModelId[] = []): SpeechModelId {
  const picked = SPEECH_MODEL_IDS.find(id => id === chosen)
  if (picked !== undefined) return picked
  const fits = speechModelThatFits(memoryGb)
  return fits === 'large' && installed.includes('small') && !installed.includes('large') ? 'small' : fits
}

/** @returns how a model's files are handed to the speech library, each kind of model its own way. */
export function recognizerConfig(model: SpeechModelId, file: (name: string) => string): Record<string, unknown> {
  const shared = { numThreads: 2, provider: 'cpu' }
  if (model === 'large') return { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') }, tokens: file('tokens.txt'), modelType: 'nemo_transducer', ...shared, numThreads: 4 } }
  return { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { whisper: { encoder: file('tiny-encoder.int8.onnx'), decoder: file('tiny-decoder.int8.onnx'), language: '', task: 'transcribe' }, tokens: file('tiny-tokens.txt'), ...shared } }
}

/** What this app uses of the speech library. */
export interface SpeechLibrary {
  OfflineRecognizer: typeof OfflineRecognizer
  Vad: typeof Vad
}

/**
 * The speech library, out of what an `import()` of it gives. The library is a CommonJS module that sets its names
 * from other modules' properties, so an import in the app sees only the first of them and `default`, which holds
 * them all; the test runner spreads them out. Both shapes are taken.
 * @param loaded - what `import('sherpa-onnx-node')` resolved to.
 * @throws when the names are in neither place, so a library that changed is told apart from a bug of ours.
 */
export function speechLibrary(loaded: unknown): SpeechLibrary {
  const direct = loaded as Partial<SpeechLibrary> & { default?: Partial<SpeechLibrary> } | undefined
  for (const place of [direct, direct?.default]) {
    if (typeof place?.OfflineRecognizer?.createAsync === 'function' && typeof place.Vad === 'function') return place as SpeechLibrary
  }
  throw new Error('Speech could not start: the speech library is not the one this app was built with.')
}

export const vadConfig = (model: string) => ({ sileroVad: { model, threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: 1.2, maxSpeechDuration: 60, windowSize: 512 }, sampleRate: 16000, numThreads: 1, provider: 'cpu' })

/** The most samples one frame from the window may hold. */
export const FRAME_MOST = 4096

/**
 * One frame of microphone audio as the window sent it, fit to hear. A loud voice or one close to the microphone
 * goes past the scale of -1 to 1, and a driver may hand over a sample that is no number: those are trimmed to the
 * scale and silenced, never refused, since refusing one ends the whole recording for a sound a person made.
 * @returns the frame itself when nothing was out of scale, else a copy with the samples trimmed.
 * @throws when it is not a frame of audio at all, or is longer than any frame the window sends.
 */
export function microphoneFrame(samples: unknown): Float32Array {
  if (!(samples instanceof Float32Array) || samples.length > FRAME_MOST) throw new Error('Invalid microphone audio.')
  if (samples.every(value => value >= -1 && value <= 1)) return samples
  return samples.map(value => (Number.isNaN(value) ? 0 : Math.max(-1, Math.min(1, value))))
}

/**
 * How much of what came before the detector's mark is read with it, in samples: half a second. The detector marks
 * the start of speech a moment late, so a first word said quickly ("Open", "What") would be left out.
 */
export const SPEECH_LEAD = 8000

/** The longest one recording goes on, in samples: a minute. Past it nothing more is taken in. */
export const RECORDING_MOST = 60 * 16000

/** A single bounded recording. Silero owns speech cuts, including manual-stop flush. */
export class SpeechCut {
  readonly frames = new PcmFrames()
  /** Every frame the detector was given, in order: what it marks is read back from here, with its lead. */
  private readonly kept: Float32Array[] = []
  samples = 0
  lastSpeech = 0
  constructor(readonly vad: Vad) {}
  private hear(frame: Float32Array): void {
    this.kept.push(frame)
    this.vad.acceptWaveform(frame)
  }
  push(pcm: Float32Array): boolean {
    for (const frame of this.frames.push(pcm)) {
      // What is kept is bounded here, whether or not the window stops sending when it is told to.
      if (this.samples >= RECORDING_MOST) break
      this.hear(frame)
      this.samples += frame.length
      if (this.vad.isDetected()) this.lastSpeech = this.samples
    }
    return !this.vad.isEmpty() || this.samples >= RECORDING_MOST
  }
  /** @returns each stretch of speech, from a moment before the detector's mark to its end, and never the same audio twice. */
  finish(): Float32Array[] {
    for (const frame of this.frames.flush()) this.hear(frame)
    this.vad.flush()
    const whole = new Float32Array(this.kept.reduce((sum, frame) => sum + frame.length, 0))
    let at = 0
    for (const frame of this.kept) { whole.set(frame, at); at += frame.length }
    const segments: Float32Array[] = []
    // Where the stretch before ended: a lead never reaches back into audio already read.
    let read = 0
    while (!this.vad.isEmpty()) {
      const segment = this.vad.front(false)
      const end = segment.start + segment.samples.length
      this.lastSpeech = end
      const from = Math.max(read, segment.start - SPEECH_LEAD)
      // A mark that does not fit what was kept is not guessed at: the detector's own stretch is read as it is.
      segments.push(segment.samples.length > 0 && segment.start >= read && end <= whole.length ? whole.slice(from, end) : segment.samples)
      read = Math.max(read, end)
      this.vad.pop()
    }
    return segments
  }
}

