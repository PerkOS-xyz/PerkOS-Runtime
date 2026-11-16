import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Vad } from 'sherpa-onnx-node'
import { PcmFrames, allowsMicrophone } from '../src/shared/speech'
import { execFileSync } from 'node:child_process'
import { SPEECH_FILES, SpeechCut, microphoneFrame, speechLibrary, vadConfig } from '../src/main/speech-core'
import { downloadVerified } from '../src/main/core/download'

// A mono PCM16 WAV from the model publisher. No microphone or network in tests.
function fixture(): Float32Array {
  const wav = readFileSync(new URL('./fixtures/speech/speech.wav', import.meta.url))
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
  let offset = 12
  while (wav.toString('ascii', offset, offset + 4) !== 'data') offset += 8 + wav.readUInt32LE(offset + 4)
  const size = wav.readUInt32LE(offset + 4)
  return Float32Array.from({ length: size / 2 }, (_, i) => wav.readInt16LE(offset + 8 + i * 2) / 32768)
}

import { RECORDING_MOST, SPEECH_LEAD } from '../src/main/speech-core'

describe('local dictation', () => {
  it('frames irregular PCM chunks without losing samples, padding only the final frame', () => {
    const samples = fixture()
    const framing = new PcmFrames()
    const frames: Float32Array[] = []
    for (let i = 0; i < samples.length; i += 777) frames.push(...framing.push(samples.slice(i, i + 777)))
    frames.push(...framing.flush())
    expect(frames.every(frame => frame.length === 512)).toBe(true)
    const joined = Float32Array.from(frames.flatMap(frame => Array.from(frame)))
    expect(joined.slice(0, samples.length)).toEqual(samples)
    expect(joined.slice(samples.length).every(sample => sample === 0)).toBe(true)
    expect(framing.flush()).toEqual([])
  })

  it('trims a frame that goes past the scale instead of refusing it', () => {
    // In scale: the frame itself, untouched and not copied.
    const quiet = Float32Array.from([0, 0.5, -1, 1])
    expect(microphoneFrame(quiet)).toBe(quiet)
    // Past the scale: trimmed to it. No number at all: silence. The frame the window sent is left as it was.
    const loud = Float32Array.from([0.25, 1.5, -2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    expect([...microphoneFrame(loud)]).toEqual([0.25, 1, -1, 0, 1, -1])
    expect(loud[1]).toBe(1.5)
    expect(() => microphoneFrame([0.1])).toThrow('Invalid microphone audio.')
    expect(() => microphoneFrame(new Float64Array(8))).toThrow('Invalid microphone audio.')
    expect(() => microphoneFrame(new Float32Array(4097))).toThrow('Invalid microphone audio.')
    expect(microphoneFrame(new Float32Array(4096))).toHaveLength(4096)
  })

  it('cuts fixture speech after silence and flushes speech on manual stop', () => {
    const model = fileURLToPath(new URL('./fixtures/speech/silero_vad.onnx', import.meta.url))
    const samples = fixture()
    const cut = new SpeechCut(new Vad(vadConfig(model), 65))
    expect(cut.push(new Float32Array(16000))).toBe(false)
    let stopped = false
    for (let i = 0; i < samples.length && !stopped; i += 777) stopped = cut.push(samples.slice(i, i + 777))
    for (let i = 0; i < 50 && !stopped; i++) stopped = cut.push(new Float32Array(512))
    expect(stopped).toBe(true)
    const segments = cut.finish()
    expect(segments.length).toBeGreaterThan(0)
    expect(segments[0]!.length).toBeGreaterThan(4000)
    expect(cut.samples - cut.lastSpeech).toBeGreaterThanOrEqual(16000)
    const manual = new SpeechCut(new Vad(vadConfig(model), 65))
    for (let i = 0; i < Math.min(samples.length, 3 * 16000); i += 512) manual.push(samples.slice(i, i + 512))
    expect(manual.finish().length).toBeGreaterThan(0)
    const silence = new SpeechCut(new Vad(vadConfig(model), 65))
    silence.push(new Float32Array(32000))
    expect(silence.finish()).toEqual([])
  })

  it('keeps the reviewed speech manifest pinned and the detector fixture identical', () => {
    expect(SPEECH_FILES.map(file => [file.name, file.sha256, file.bytes])).toEqual([
      ['tiny-encoder.int8.onnx', 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434', 12937772],
      ['tiny-decoder.int8.onnx', 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925', 89855401],
      ['tiny-tokens.txt', 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', 816730],
      ['silero_vad.onnx', '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6', 643854],
    ])
    for (const file of SPEECH_FILES.slice(0, 3)) {
      expect(file.url).toBe(`https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/65176e2deb88badc814a94058666cadccc29b61c/${file.name}`)
    }
    expect(SPEECH_FILES[3].url).toBe('https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx')
    const detector = readFileSync(new URL('./fixtures/speech/silero_vad.onnx', import.meta.url))
    expect(createHash('sha256').update(detector).digest('hex')).toBe(SPEECH_FILES[3].sha256)
    expect(detector.length).toBe(SPEECH_FILES[3].bytes)
  })

  it.each(SPEECH_FILES)('refuses corrupt bytes from the actual $name pin', async file => {
    const dir = mkdtempSync(join(tmpdir(), 'perkos-speech-'))
    const fetch = vi.fn(async () => new Response('wrong bytes'))
    vi.stubGlobal('fetch', fetch)
    try {
      const dest = join(dir, file.name)
      await expect(downloadVerified(file, dest)).rejects.toThrow('checksum')
      expect(fetch).toHaveBeenCalledWith(file.url, {})
      expect(existsSync(dest)).toBe(false)
      expect(existsSync(`${dest}.part`)).toBe(false)
    } finally { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('finds the speech library where a real import puts it, which is not where the test runner puts it', () => {
    // Asked of Node itself, outside the test runner: the runner spreads a CommonJS module's names out, and the
    // app's own import does not.
    const script = `const loaded = await import('sherpa-onnx-node')
      const holds = place => typeof place?.OfflineRecognizer?.createAsync === 'function' && typeof place?.Vad === 'function'
      console.log(JSON.stringify({ direct: holds(loaded), underDefault: holds(loaded.default) }))`
    const real = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 20_000 })) as { direct: boolean; underDefault: boolean }
    expect(real.direct || real.underDefault).toBe(true)
    // The same shape, made by hand, goes through the app's loader: it must come out with both names.
    const names = { OfflineRecognizer: class { static createAsync = async (): Promise<undefined> => undefined }, Vad: class {} }
    const asTheAppSeesIt = { OnlineRecognizer: class {}, ...(real.direct ? names : {}), ...(real.underDefault ? { default: names } : {}) }
    const found = speechLibrary(asTheAppSeesIt)
    expect(found.OfflineRecognizer.createAsync).toBe(names.OfflineRecognizer.createAsync)
    expect(found.Vad).toBe(names.Vad)
  })

  it('takes the speech library spread out or under default, and says so when it is neither', async () => {
    const names = { OfflineRecognizer: class { static createAsync = async (): Promise<undefined> => undefined }, Vad: class {} }
    expect(speechLibrary(names)).toBe(names)
    expect(speechLibrary({ OnlineRecognizer: class {}, default: names })).toBe(names)
    // The library as the test runner hands it over is taken too.
    expect(speechLibrary(await import('sherpa-onnx-node')).Vad).toBe(Vad)
    for (const broken of [undefined, {}, { default: {} }, { OfflineRecognizer: class {}, Vad: class {} }, { default: { OfflineRecognizer: names.OfflineRecognizer } }]) {
      expect(() => speechLibrary(broken)).toThrow('Speech could not start: the speech library is not the one this app was built with.')
    }
  })

  it('reads each stretch of speech from a moment before the detector marks it, so a first word said quickly is kept', () => {
    // A detector that marks what it is told to, over audio whose every sample is its own place in the recording.
    const detector = (marks: Array<[number, number]>) => {
      const waiting = [...marks]
      return { acceptWaveform: () => {}, isDetected: () => false, isEmpty: () => waiting.length === 0, flush: () => {}, pop: () => { waiting.shift() }, front: () => ({ start: waiting[0]![0], samples: Float32Array.from({ length: waiting[0]![1] - waiting[0]![0] }, (_, i) => waiting[0]![0] + i) }) }
    }
    const recorded = Float32Array.from({ length: 40 * 512 }, (_, i) => i)
    const cutting = (marks: Array<[number, number]>): Float32Array[] => {
      const cut = new SpeechCut(detector(marks) as never)
      for (let i = 0; i < recorded.length; i += 700) cut.push(recorded.slice(i, i + 700))
      return cut.finish()
    }
    const span = (piece: Float32Array): [number, number] => [piece[0]!, piece.at(-1)! + 1]
    expect(SPEECH_LEAD).toBe(8000)
    // Marked well into the recording: half a second before the mark comes with it, and it ends where the mark ends.
    expect(cutting([[12000, 16000]]).map(span)).toEqual([[4000, 16000]])
    // Marked near the start: everything from the start, and nothing from before it.
    expect(cutting([[3000, 9000]]).map(span)).toEqual([[0, 9000]])
    expect(cutting([[0, 5000]]).map(span)).toEqual([[0, 5000]])
    // Two stretches close together: the second one's lead stops where the first ended, so no audio is read twice.
    expect(cutting([[2000, 6000], [9000, 15000]]).map(span)).toEqual([[0, 6000], [6000, 15000]])
    // Every sample of a piece is the recording's own, in order.
    const piece = cutting([[12000, 16000]])[0]!
    expect([...piece]).toEqual([...recorded.slice(4000, 16000)])
    // A mark past what was recorded, or back into a stretch already read, is not guessed at: the detector's own stretch.
    expect(cutting([[20000, 30000]]).map(span)).toEqual([[20000, 30000]])
    expect(cutting([[4000, 9000], [7000, 12000]]).map(span)).toEqual([[0, 9000], [7000, 12000]])
    expect(cutting([])).toEqual([])
    // A stretch with nothing in it stays nothing: a lead alone is not speech.
    expect(cutting([[12000, 12000]]).map(piece => piece.length)).toEqual([0])
  })

  it('takes in a minute of one recording and no more, however long the window goes on sending', () => {
    let given = 0
    const detector = { acceptWaveform: (frame: Float32Array) => { given += frame.length }, isDetected: () => false, isEmpty: () => true, flush: () => {}, pop: () => {}, front: () => ({ start: 0, samples: new Float32Array() }) }
    const cut = new SpeechCut(detector as never)
    const second = new Float32Array(16000)
    let full = false
    for (let i = 0; i < 59; i++) full = cut.push(second)
    expect(full).toBe(false)
    for (let i = 0; i < 30; i++) full = cut.push(second)
    // It says it is full, and what it holds stopped growing at the limit (to the frame).
    expect(full).toBe(true)
    expect(RECORDING_MOST).toBe(960000)
    expect(cut.samples).toBe(Math.ceil(RECORDING_MOST / 512) * 512)
    expect(given).toBe(cut.samples)
  })

  it('finds the real detector marking where it says it does, so the lead is the audio just before the speech', () => {
    const model = fileURLToPath(new URL('./fixtures/speech/silero_vad.onnx', import.meta.url))
    const samples = fixture()
    // A second and a half of quiet room first, as a microphone gives it, then the speech. Whole frames only, so the
    // detector alone and the cut are handed the very same audio.
    const quiet = Float32Array.from({ length: 47 * 512 }, (_, i) => 0.002 * Math.sin(i * 12.9898))
    const recorded = new Float32Array(quiet.length + samples.length - samples.length % 512)
    recorded.set(quiet); recorded.set(samples.subarray(0, recorded.length - quiet.length), quiet.length)
    const plain = new Vad(vadConfig(model), 65)
    const cut = new SpeechCut(new Vad(vadConfig(model), 65))
    for (let i = 0; i < recorded.length; i += 512) { plain.acceptWaveform(recorded.slice(i, i + 512)); cut.push(recorded.slice(i, i + 512)) }
    plain.flush()
    const marked = plain.front(false)
    const pieces = cut.finish()
    expect(marked.start).toBeGreaterThan(SPEECH_LEAD)
    // The piece is the recording from half a second before the mark to the mark's end, sample for sample.
    expect(pieces[0]!.length).toBe(marked.samples.length + SPEECH_LEAD)
    expect(pieces[0]).toEqual(recorded.slice(marked.start - SPEECH_LEAD, marked.start + marked.samples.length))
    expect(pieces[0]!.slice(SPEECH_LEAD)).toEqual(marked.samples)
  })

  it('allows only microphone media in the app window and exact app URL', () => {
    const url = 'file:///app/index.html'
    expect(allowsMicrophone('media', true, url, url, ['audio'])).toBe(true)
    for (const permission of ['notifications', 'geolocation', 'camera', 'clipboard-read']) expect(allowsMicrophone(permission, true, url, url)).toBe(false)
    expect(allowsMicrophone('media', false, url, url)).toBe(false)
    expect(allowsMicrophone('media', true, 'https://other.test', url)).toBe(false)
    expect(allowsMicrophone('media', true, 'file:///other.html', url)).toBe(false)
    expect(allowsMicrophone('media', true, url, url, ['video'])).toBe(false)
    expect(allowsMicrophone('media', true, url, url, ['audio', 'video'])).toBe(false)
    expect(allowsMicrophone('media', true, url, url, [])).toBe(false)
  })
})
