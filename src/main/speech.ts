import { type SpeechModelId, type VoiceStep, DOWNLOAD_PAUSED, SPEECH_MODEL_IDS, voiceNote } from '../shared/speech'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ipcMain, systemPreferences, type BrowserWindow } from 'electron'
import type { OfflineRecognizer } from 'sherpa-onnx-node'
import type { SpeechApi } from '../shared/speech'
import type { AppWindows } from './app-windows'
import { downloadFromAny } from './core/download'
import { timed } from './core/perf'
import { DETECTOR_FILE, SPEECH_MODELS, SpeechCut, type SpeechFile, microphoneFrame, recognizerConfig, speechLibrary, speechModelFor, speechModelThatFits, vadConfig } from './speech-core'

/**
 * @param journal - keeps a step of a conversation by voice. Left out, the steps are not kept.
 * @param memoryGb - this computer's memory, which decides the speech model until the person chooses one.
 */
export function connectSpeech(windows: AppWindows, dataDir: string, trusted: (window: BrowserWindow, frameUrl: string) => boolean, journal?: (step: VoiceStep, detail: Record<string, string | number | boolean>) => void, memoryGb = totalmem() / 2 ** 30): () => void {
  const dir = join(dataDir, 'speech')
  // What the person chose is kept beside the models, not among them: removing the models does not forget it.
  const choice = join(dataDir, 'speech-model')
  const chosen = (): string | undefined => { try { return readFileSync(choice, 'utf8').trim() } catch { return undefined } }
  const place = (model: SpeechModelId, name: string): string => join(dir, SPEECH_MODELS[model].folder, name)
  /** Every file a model needs, each with where it is kept: its own, then the detector all of them use. */
  const needs = (model: SpeechModelId): Array<{ file: SpeechFile; at: string }> => [...SPEECH_MODELS[model].files.map(file => ({ file, at: place(model, file.name) })), { file: DETECTOR_FILE, at: join(dir, DETECTOR_FILE.name) }]
  const size = (model: SpeechModelId): number => needs(model).reduce((sum, each) => sum + each.file.bytes, 0)
  const installed = (model: SpeechModelId): boolean => needs(model).every(each => existsSync(each.at))
  const partial = (at: string): number => { try { return statSync(`${at}.part`).size } catch { return 0 } }
  /**
   * The bytes of a model already on the disk: its whole files, and what arrived of one that stopped half-way. Nothing
   * counts until one of its own files has begun: the detector every model shares is not a download of this one.
   */
  const kept = (model: SpeechModelId): number => {
    const begun = SPEECH_MODELS[model].files.some(file => existsSync(place(model, file.name)) || partial(place(model, file.name)) > 0)
    return begun ? needs(model).reduce((sum, each) => sum + (existsSync(each.at) ? each.file.bytes : Math.min(each.file.bytes, partial(each.at))), 0) : 0
  }
  const using = (): SpeechModelId => speechModelFor(memoryGb, chosen(), SPEECH_MODEL_IDS.filter(installed))
  let progress: number | undefined
  let preparing: Promise<void> | undefined
  /** The download that is running, with its own way to stop: pausing it does not end the service. */
  let download: AbortController | undefined
  let recognizer: OfflineRecognizer | undefined
  /** The model the recognizer was made from: another one chosen since means it is made again. */
  let loaded: SpeechModelId | undefined
  let recording: { id: string; cut: SpeechCut; started: number } | undefined
  let decoding = false
  const controller = new AbortController()
  const api: SpeechApi = {
    microphonePermission: async () => process.platform === 'darwin' || process.platform === 'win32'
      ? systemPreferences.getMediaAccessStatus('microphone') : 'unknown',
    status: async () => {
      const model = using()
      return {
        installed: installed(model), bytes: size(model), ...(progress === undefined ? {} : { progress }), model, chosen: SPEECH_MODEL_IDS.some(id => id === chosen()), fits: speechModelThatFits(memoryGb),
        models: SPEECH_MODEL_IDS.map(id => ({ id, label: SPEECH_MODELS[id].label, about: SPEECH_MODELS[id].about, credit: SPEECH_MODELS[id].credit, bytes: size(id), installed: installed(id), kept: kept(id) })),
      }
    },
    choose: async model => {
      const id = SPEECH_MODEL_IDS.find(each => each === model)
      if (id === undefined) throw new Error('That is not a voice model this app has.')
      if (preparing) throw new Error('Wait for the voice model to be ready before changing it.')
      if (recording || decoding) throw new Error('Wait for speech to finish before changing the model.')
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(choice, id)
    },
    ready: async () => {
      if (preparing) return preparing
      preparing = (async () => {
        const model = using()
        const bytes = size(model)
        let complete = 0
        const mine = new AbortController()
        const signal = AbortSignal.any([controller.signal, mine.signal])
        download = mine
        try {
          // Said from the first moment, before the first byte: what is already here is read again before any arrives.
          if (!installed(model)) progress = Math.min(99, Math.floor(100 * kept(model) / bytes))
          try {
            for (const { file, at } of needs(model)) {
              // Our own server first, then the publisher's address: the same bytes, held to the same pin.
              await downloadFromAny({ urls: [file.ours, file.url], sha256: file.sha256 }, at, done => { progress = Math.min(99, Math.floor(100 * (complete + done) / bytes)) }, signal)
              complete += file.bytes
            }
          } catch (failure) {
            // Paused by the person: said as that, not as a network that failed.
            throw mine.signal.aborted ? new Error(DOWNLOAD_PAUSED) : failure
          } finally { download = undefined }
          // The files are here: what is left is loading them, which is not a download.
          progress = undefined
          // Another model was chosen since: the recognizer is made again, but never under a dictation that is using it.
          if (loaded !== model && !recording && !decoding) recognizer = undefined
          if (recognizer === undefined) {
            const native = speechLibrary(await import('sherpa-onnx-node'))
            recognizer = await native.OfflineRecognizer.createAsync(recognizerConfig(model, name => place(model, name)))
            loaded = model
          }
        } finally { progress = undefined; preparing = undefined }
      })()
      return preparing
    },
    pause: async () => { download?.abort() },
    start: async () => {
      const { Vad } = speechLibrary(await import('sherpa-onnx-node'))
      if (!recognizer || preparing || recording || decoding) throw new Error('Speech is not ready or another dictation is active.')
      const id = randomUUID()
      recording = { id, cut: new SpeechCut(new Vad(vadConfig(join(dir, DETECTOR_FILE.name)), 65)), started: performance.now() }
      return id
    },
    pcm: async (id, samples) => {
      if (recording?.id !== id) throw new Error('This dictation has ended.')
      return recording.cut.push(microphoneFrame(samples))
    },
    stop: async id => {
      if (recording?.id !== id || !recognizer) throw new Error('This dictation has ended.')
      const session = recording
      recording = undefined
      decoding = true
      try {
        const text: string[] = []
        for (const samples of session.cut.finish()) {
          const stream = recognizer.createStream()
          stream.acceptWaveform({ samples, sampleRate: 16000 })
          text.push((await recognizer.decodeAsync(stream)).text.trim())
        }
        const endOfSpeech = session.started + (session.cut.lastSpeech || session.cut.samples) / 16
        console.info(`[speech] End of speech to text: ${Math.round(performance.now() - endOfSpeech)} ms`)
        return text.filter(Boolean).join(' ')
      } finally { decoding = false }
    },
    cancel: async id => { if (recording?.id === id) recording = undefined },
    note: async (step, detail) => {
      const note = voiceNote(step, detail)
      if (note !== undefined) journal?.(note.step, note.detail)
    },
    remove: async () => {
      if (preparing) throw new Error('Wait for the voice model to be ready before removing it.')
      if (recording || decoding) throw new Error('Wait for speech to finish before removing the model.')
      recognizer = undefined
      loaded = undefined
      rmSync(dir, { recursive: true, force: true })
    },
  }
  for (const [name, handler] of Object.entries(api)) ipcMain.handle(`perkos:speech.${name}`, (event, ...args) => timed(`window.call.speech.${name}`, () => {
    const window = windows.of(event.sender)
    const frame = event.senderFrame
    if (window === undefined || frame == null || frame !== window.webContents.mainFrame || !trusted(window, frame.url)) {
      throw new Error('Speech is available only in this computer’s app window.')
    }
    return (handler as (...args: unknown[]) => unknown)(...args)
  }))
  return () => { controller.abort(); recording = undefined; for (const name of Object.keys(api)) ipcMain.removeHandler(`perkos:speech.${name}`) }
}
