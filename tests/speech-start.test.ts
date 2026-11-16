import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The app's side of dictation, with the speech library in the shape the app's own import gives it: one name by
// itself and the rest under `default`. The test runner would spread the real library's names out and hide the
// difference, so the library is stood in for here.
const library = vi.hoisted(() => {
  const made: object[] = []
  // Every frame the detector was handed, as it was handed.
  const heard: Float32Array[] = []
  class Vad {
    constructor(readonly config: object, readonly seconds: number) {}
    acceptWaveform(frame: Float32Array): void { heard.push(frame) }
    isEmpty(): boolean { return true }
    isDetected(): boolean { return false }
    front(): { start: number; samples: Float32Array } { return { start: 0, samples: new Float32Array() } }
    pop(): void {}
    flush(): void {}
  }
  const OfflineRecognizer = { createAsync: async (config: object) => { made.push(config); return { createStream: () => ({ acceptWaveform: () => {} }), decodeAsync: async () => ({ text: '' }) } } }
  return { made, heard, names: { OfflineRecognizer, Vad } }
})
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
// A real import has no `OfflineRecognizer` and no `Vad` of its own: reading them gives undefined. The runner refuses
// to read a name a stand-in does not list, so they are listed, as undefined.
vi.mock('sherpa-onnx-node', () => ({ OnlineRecognizer: class {}, OfflineRecognizer: undefined, Vad: undefined, default: library.names }))
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(name, handler) }, removeHandler: (name: string) => { handlers.delete(name) } } }))
vi.mock('../src/main/core/download', () => ({ downloadVerified: async () => undefined }))

const { connectSpeech } = await import('../src/main/speech')
const { voiceNote } = await import('../src/shared/speech')

describe('dictation in the app', () => {
  let dir: string
  let stop: () => void
  const frame = {}
  const kept: Array<[string, object]> = []
  const window = { webContents: { mainFrame: frame } }
  const call = async (name: string, ...args: unknown[]): Promise<unknown> => handlers.get(`perkos:speech.${name}`)!({ sender: window.webContents, senderFrame: frame }, ...args)
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'perkos-speech-start-'))
    library.made.length = 0
    kept.length = 0
    stop = connectSpeech(window as never, dir, () => true, (step, detail) => { kept.push([step, detail]) })
  })
  afterEach(() => { stop(); rmSync(dir, { recursive: true, force: true }) })

  it('gets speech ready and records with the library as the app imports it', async () => {
    await call('ready')
    expect(library.made).toHaveLength(1)
    const id = await call('start')
    expect(typeof id).toBe('string')
    expect(await call('pcm', id, new Float32Array(512))).toBe(false)
    expect(await call('stop', id)).toBe('')
    // Ready once: a second call does not load the model again.
    await call('ready')
    expect(library.made).toHaveLength(1)
  })

  it('goes on recording when a frame is louder than the scale, and refuses only what is not audio', async () => {
    library.heard.length = 0
    await call('ready')
    const id = await call('start')
    // A loud word, and a sample a driver handed over that is no number: the recording goes on.
    expect(await call('pcm', id, Float32Array.from([0.2, 1.4, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.9]))).toBe(false)
    expect(await call('pcm', id, new Float32Array(512))).toBe(false)
    // What the detector was handed is the trimmed audio, not the frame as it came: nothing past the scale, no hole.
    const given = library.heard.flatMap(frame => [...frame])
    expect(given.slice(0, 7)).toEqual([Math.fround(0.2), 1, -1, 0, 1, -1, Math.fround(-0.9)])
    expect(given.every(value => value >= -1 && value <= 1)).toBe(true)
    // Not a frame of audio, or longer than any the window sends: that is refused.
    await expect(call('pcm', id, [0.1, 0.2])).rejects.toThrow('Invalid microphone audio.')
    await expect(call('pcm', id, new Float32Array(4097))).rejects.toThrow('Invalid microphone audio.')
    expect(await call('stop', id)).toBe('')
  })

  it('answers only the app window', async () => {
    const other = { sender: {}, senderFrame: frame }
    expect(() => handlers.get('perkos:speech.ready')!(other)).toThrow('Speech is available only in this computer')
  })

  it('keeps the steps of a conversation by voice it knows, with short values and never anything else', async () => {
    await call('note', 'speak-error', { code: 'not-allowed', piece: 1, said: true, why: `a  long\nreason ${'x'.repeat(200)}`, nested: { no: 1 }, 'bad key': 1, none: null, much: Number.POSITIVE_INFINITY })
    expect(kept).toHaveLength(1)
    expect(kept[0]![0]).toBe('speak-error')
    expect(kept[0]![1]).toEqual({ code: 'not-allowed', piece: 1, said: true, why: `a long reason ${'x'.repeat(66)}` })
    // A step the app does not know, or no step: nothing is written.
    await call('note', 'anything', { a: 1 })
    await call('note', undefined)
    await call('note', 'on')
    await call('note', 'asked', { from: 'speaking', to: 'answering' })
    expect(kept.map(each => each[0])).toEqual(['speak-error', 'on', 'asked'])
    expect(kept[1]![1]).toEqual({})
    // At most eight values of one step are kept.
    expect(Object.keys(voiceNote('heard', Object.fromEntries(Array.from({ length: 12 }, (_, at) => [`k${'abcdefghijkl'[at]}`, at])))!.detail)).toHaveLength(8)
  })
})
