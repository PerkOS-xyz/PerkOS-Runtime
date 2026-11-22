import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppWindows } from '../src/main/app-windows'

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
// Every download asked for: the places, in the order they are asked, and where the file goes. The file is put there,
// empty, as a download would leave it.
const asked = vi.hoisted(() => [] as Array<{ urls: readonly string[]; sha256: string; dest: string }>)
// A download can be held half-way: it has told how far it is, and it goes on when it is let go.
const held = vi.hoisted(() => ({ at: undefined as number | undefined, go: undefined as (() => void) | undefined, quiet: false }))
vi.mock('../src/main/core/download', () => ({
  downloadFromAny: async (file: { urls: readonly string[]; sha256: string }, dest: string, onProgress: (done: number) => void, signal?: AbortSignal) => {
    asked.push({ ...file, dest })
    if (held.at !== undefined) {
      if (!held.quiet) onProgress(held.at)
      held.at = undefined
      held.quiet = false
      // A held download ends as a real one does when it is told to stop: with the failure, and no file.
      await new Promise<void>((resolve, reject) => { held.go = resolve; signal?.addEventListener('abort', () => reject(new Error('This operation was aborted'))) })
    }
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, '')
  },
}))

const { connectSpeech } = await import('../src/main/speech')
const { DOWNLOAD_PAUSED, voiceNote } = await import('../src/shared/speech')

describe('dictation in the app', () => {
  let dir: string
  let stop: () => void
  const frame = { url: 'file:///app/index.html' }
  const kept: Array<[string, object]> = []
  const makeWindow = (mainFrame: { url: string }) => ({
    webContents: { mainFrame },
    isDestroyed: () => false,
    once: vi.fn(),
  })
  const window = makeWindow(frame)
  let windows: AppWindows
  let trustedPages: Map<unknown, string>
  const call = async (name: string, ...args: unknown[]): Promise<unknown> => handlers.get(`perkos:speech.${name}`)!({ sender: window.webContents, senderFrame: frame }, ...args)
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'perkos-speech-start-'))
    library.made.length = 0
    kept.length = 0
    asked.length = 0
    held.at = undefined
    held.go = undefined
    held.quiet = false
    windows = new AppWindows()
    windows.add(window as never)
    trustedPages = new Map([[window, frame.url]])
    connect(8)
  })
  /** The app on a computer with this much memory. */
  const connect = (memoryGb: number): void => {
    stop?.()
    stop = connectSpeech(windows, dir, (owner, url) => url === trustedPages.get(owner), (step, detail) => { kept.push([step, detail]) }, memoryGb)
  }
  afterEach(() => { stop(); rmSync(dir, { recursive: true, force: true }) })
  /** How much of a model the app says is already on the disk. */
  const keptOf = async (id: string): Promise<number> => (await call('status') as { models: Array<{ id: string; kept: number }> }).models.find(model => model.id === id)!.kept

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

  it('returns dictation results to the calling project window', async () => {
    const projectFrame = { url: 'file:///app/index.html?project=example' }
    const project = makeWindow(projectFrame)
    windows.add(project as never)
    trustedPages.set(project, projectFrame.url)
    const invoke = (name: string, ...args: unknown[]) =>
      handlers.get(`perkos:speech.${name}`)!({ sender: project.webContents, senderFrame: projectFrame }, ...args)
    await invoke('ready')
    const id = await invoke('start')
    expect(typeof id).toBe('string')
    expect(await invoke('pcm', id, new Float32Array(512))).toBe(false)
    expect(await invoke('stop', id)).toBe('')
  })

  it('refuses unregistered windows, subframes, and untrusted pages', () => {
    const projectFrame = { url: 'file:///app/index.html?project=example' }
    const project = makeWindow(projectFrame)
    trustedPages.set(project, projectFrame.url)
    const status = handlers.get('perkos:speech.status')!
    const refusal = 'Speech is available only in this computer'
    expect(() => status({ sender: project.webContents, senderFrame: projectFrame })).toThrow(refusal)
    windows.add(project as never)
    expect(() => status({ sender: project.webContents, senderFrame: { ...projectFrame } })).toThrow(refusal)
    projectFrame.url = 'https://other.test/'
    expect(() => status({ sender: project.webContents, senderFrame: projectFrame })).toThrow(refusal)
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

  it('hears with the large model where the computer has the memory, and asks our own server for each file first', async () => {
    connect(32)
    const before = await call('status') as { installed: boolean; bytes: number; model: string; chosen: boolean; models: Array<{ id: string; bytes: number; installed: boolean; credit: string }> }
    expect(before).toMatchObject({ installed: false, model: 'large', chosen: false, fits: 'large', bytes: 671220638 })
    expect(before.models.map(model => [model.id, model.bytes, model.installed])).toEqual([['large', 671220638, false], ['small', 104253757, false]])
    expect(before.models[0]!.credit).toContain('NVIDIA')
    await call('ready')
    // Our address first, then the publisher's, for every file; the model in its own folder, the detector beside it.
    expect(asked.map(file => file.dest.slice(dir.length + 1))).toEqual(['speech/large/encoder.int8.onnx', 'speech/large/decoder.int8.onnx', 'speech/large/joiner.int8.onnx', 'speech/large/tokens.txt', 'speech/silero_vad.onnx'])
    for (const file of asked) {
      expect(file.urls).toHaveLength(2)
      expect(file.urls[0]).toMatch(/^https:\/\/api\.perkos\.xyz\/downloads\/voice\//)
      expect(file.urls[1]).toMatch(/^https:\/\/(huggingface\.co|github\.com)\//)
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(library.made).toEqual([expect.objectContaining({ modelConfig: expect.objectContaining({ modelType: 'nemo_transducer', transducer: { encoder: join(dir, 'speech/large/encoder.int8.onnx'), decoder: join(dir, 'speech/large/decoder.int8.onnx'), joiner: join(dir, 'speech/large/joiner.int8.onnx') } }) })])
    expect(await call('status')).toMatchObject({ installed: true, model: 'large' })
    // Dictation works with it as with the other.
    const id = await call('start')
    expect(await call('stop', id)).toBe('')
  })

  it('hears with the small model on a computer with little memory, in the folder it always had', async () => {
    expect(await call('status')).toMatchObject({ installed: false, model: 'small', chosen: false, fits: 'small', bytes: 104253757 })
    await call('ready')
    expect(asked.map(file => file.dest.slice(dir.length + 1))).toEqual(['speech/tiny-encoder.int8.onnx', 'speech/tiny-decoder.int8.onnx', 'speech/tiny-tokens.txt', 'speech/silero_vad.onnx'])
    expect(asked.every(file => file.urls[0]!.startsWith('https://api.perkos.xyz/downloads/voice/'))).toBe(true)
    expect(library.made).toEqual([expect.objectContaining({ modelConfig: expect.objectContaining({ whisper: expect.objectContaining({ encoder: join(dir, 'speech/tiny-encoder.int8.onnx') }) }) })])
    expect(existsSync(join(dir, 'speech/large'))).toBe(false)
  })

  it('uses the model the person chose, makes the recognizer again for it, and remembers the choice', async () => {
    connect(32)
    await call('ready')
    await call('choose', 'small')
    expect(await call('status')).toMatchObject({ model: 'small', chosen: true, installed: false })
    await call('ready')
    expect(library.made).toHaveLength(2)
    expect(library.made[1]).toMatchObject({ modelConfig: { whisper: {} } })
    // Ready again with nothing changed: the model is not loaded a third time.
    await call('ready')
    expect(library.made).toHaveLength(2)
    expect((await call('status') as { models: Array<{ installed: boolean }> }).models.map(model => model.installed)).toEqual([true, true])
    // The app closed and opened again, and the models removed: the choice is still the person's.
    connect(32)
    expect(await call('status')).toMatchObject({ model: 'small', chosen: true, installed: true })
    await call('remove')
    expect(await call('status')).toMatchObject({ model: 'small', chosen: true, installed: false })
    expect(existsSync(join(dir, 'speech'))).toBe(false)
    await call('choose', 'large')
    expect(await call('status')).toMatchObject({ model: 'large', chosen: true })
  })

  it('refuses a model it does not have, and a change while someone is dictating', async () => {
    for (const other of ['huge', '', undefined, 3, '../large']) await expect(call('choose', other)).rejects.toThrow('That is not a voice model this app has.')
    await call('ready')
    const id = await call('start')
    await expect(call('choose', 'large')).rejects.toThrow('Wait for speech to finish before changing the model.')
    expect(await call('status')).toMatchObject({ model: 'small', chosen: false })
    await call('stop', id)
    await call('choose', 'large')
    expect(await call('status')).toMatchObject({ model: 'large', chosen: true })
  })

  it('goes on with the small model a computer already has, even with memory for the large one, until the person chooses', async () => {
    // As every earlier version left it: the small model downloaded, on a computer with plenty of memory.
    await call('ready')
    expect(asked).toHaveLength(4)
    connect(32)
    asked.length = 0
    library.made.length = 0
    expect(await call('status')).toMatchObject({ model: 'small', installed: true, chosen: false, fits: 'large' })
    await call('ready')
    // Dictation is ready with what is here: every file asked for was already there, and none of the large model's.
    expect(asked.map(file => file.dest.slice(dir.length + 1))).toEqual(['speech/tiny-encoder.int8.onnx', 'speech/tiny-decoder.int8.onnx', 'speech/tiny-tokens.txt', 'speech/silero_vad.onnx'])
    expect(library.made).toEqual([expect.objectContaining({ modelConfig: expect.objectContaining({ whisper: expect.anything() }) })])
    // The person asks for the large one: now it is downloaded and used.
    await call('choose', 'large')
    await call('ready')
    expect(asked.some(file => file.dest.endsWith('speech/large/encoder.int8.onnx'))).toBe(true)
    expect(library.made[1]).toMatchObject({ modelConfig: { modelType: 'nemo_transducer' } })
    // With both removed and no choice, a computer with the memory starts with the large one.
    await call('remove')
    rmSync(join(dir, 'speech-model'))
    expect(await call('status')).toMatchObject({ model: 'large', chosen: false, fits: 'large' })
  })

  it('says how far a download is, lets nothing change under it, and stops saying so once the files are here', async () => {
    connect(32)
    // Held half-way through the first and largest file.
    held.at = 326141147
    const ready = call('ready') as Promise<void>
    await vi.waitFor(() => expect(held.go).toBeDefined())
    expect(await call('status')).toMatchObject({ model: 'large', installed: false, progress: 48 })
    // Said as what it is: a model on its way, not someone speaking.
    await expect(call('choose', 'small')).rejects.toThrow('Wait for the voice model to be ready before changing it.')
    await expect(call('remove')).rejects.toThrow('Wait for the voice model to be ready before removing it.')
    await expect(call('start')).rejects.toThrow('Speech is not ready or another dictation is active.')
    // Asked for again meanwhile: the same download, not a second one.
    const again = call('ready') as Promise<void>
    held.go!()
    await Promise.all([ready, again])
    expect(asked).toHaveLength(5)
    expect(library.made).toHaveLength(1)
    const after = await call('status') as { progress?: number; installed: boolean }
    expect(after.installed).toBe(true)
    expect(after.progress).toBeUndefined()
  })

  it('pauses a download where it is, tells whoever waited that it was paused, and goes on from what arrived', async () => {
    connect(32)
    // Nothing of it is here: the detector alone would not count, and there is not even that.
    expect(await call('status')).toMatchObject({ model: 'large', installed: false })
    expect(await keptOf('large')).toBe(0)
    held.at = 326141147
    const ready = call('ready') as Promise<void>
    await vi.waitFor(() => expect(held.go).toBeDefined())
    // What a download leaves when it stops half-way: the part that arrived, under the name it will have.
    mkdirSync(dirname(asked[0]!.dest), { recursive: true })
    writeFileSync(`${asked[0]!.dest}.part`, Buffer.alloc(4096))
    await call('pause')
    await expect(ready).rejects.toThrow(DOWNLOAD_PAUSED)
    const paused = await call('status') as { progress?: number; installed: boolean }
    expect(paused.installed).toBe(false)
    expect(paused.progress).toBeUndefined()
    expect(await keptOf('large')).toBe(4096)
    expect(existsSync(asked[0]!.dest)).toBe(false)
    // Paused is not busy: the model can be changed. What arrived of the other one is still told, so it can be removed.
    await call('choose', 'small')
    expect(await call('status')).toMatchObject({ model: 'small', installed: false })
    expect(await keptOf('small')).toBe(0)
    expect(await keptOf('large')).toBe(4096)
    await call('choose', 'large')
    // Asked for again, it starts from the same file and ends with all of them.
    asked.length = 0
    await call('ready')
    expect(asked[0]!.dest.endsWith('encoder.int8.onnx')).toBe(true)
    expect(asked).toHaveLength(5)
    expect(await call('status')).toMatchObject({ installed: true })
    expect(await keptOf('large')).toBe(671220638)
    expect(library.made).toHaveLength(1)
  })

  it('says a download is on from the moment it is asked for, starting at what was already here', async () => {
    connect(32)
    mkdirSync(join(dir, 'speech', 'large'), { recursive: true })
    // A quarter of the largest file arrived before.
    writeFileSync(join(dir, 'speech', 'large', 'encoder.int8.onnx.part'), Buffer.alloc(0))
    truncateSync(join(dir, 'speech', 'large', 'encoder.int8.onnx.part'), 167805160)
    // Held before it has told anything: the first answer has not come.
    held.at = 0
    held.quiet = true
    const ready = call('ready') as Promise<void>
    await vi.waitFor(() => expect(held.go).toBeDefined())
    expect(await call('status')).toMatchObject({ installed: false, progress: 25 })
    held.go!()
    await ready
  })

  it('pauses nothing when no download is running, and says a download the app ended as what it was', async () => {
    connect(32)
    await call('pause')
    held.at = 1000
    const ready = call('ready') as Promise<void>
    await vi.waitFor(() => expect(held.go).toBeDefined())
    // The app closing is not the person pausing.
    stop()
    await expect(ready).rejects.toThrow('This operation was aborted')
    connect(32)
  })

  it('does not count the detector another model brought as a download of this one, and removes what a pause left', async () => {
    connect(8)
    await call('ready')
    await call('choose', 'large')
    // The small model and the detector are here; of the large one, nothing.
    expect(await call('status')).toMatchObject({ model: 'large', installed: false })
    expect(await keptOf('large')).toBe(0)
    mkdirSync(join(dir, 'speech', 'large'), { recursive: true })
    writeFileSync(join(dir, 'speech', 'large', 'encoder.int8.onnx.part'), Buffer.alloc(100))
    // Once its own download began, the detector that is already here counts as part of it: 100 bytes and the detector.
    expect(await keptOf('large')).toBe(100 + 643854)
    // A part cannot count for more than its file: the tokens are 93939 bytes.
    writeFileSync(join(dir, 'speech', 'large', 'tokens.txt.part'), Buffer.alloc(200000))
    expect(await keptOf('large')).toBe(100 + 643854 + 93939)
    await call('remove')
    expect(existsSync(join(dir, 'speech'))).toBe(false)
    expect(await keptOf('large')).toBe(0)
    expect(await keptOf('small')).toBe(0)
  })

  it('reads the kept choice as it was written, and takes anything else as no choice', async () => {
    connect(32)
    writeFileSync(join(dir, 'speech-model'), 'small\n')
    expect(await call('status')).toMatchObject({ model: 'small', chosen: true })
    for (const junk of ['', 'huge', '../large', '{"model":"small"}']) {
      writeFileSync(join(dir, 'speech-model'), junk)
      expect(await call('status')).toMatchObject({ model: 'large', chosen: false })
    }
  })
})
