import { type VoiceStep, voiceNote } from '../shared/speech'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ipcMain, type BrowserWindow } from 'electron'
import type { OfflineRecognizer } from 'sherpa-onnx-node'
import type { SpeechApi } from '../shared/speech'
import { downloadVerified } from './core/download'
import { SPEECH_FILES, SpeechCut, speechLibrary, vadConfig } from './speech-core'

/**
 * @param journal - keeps a step of a conversation by voice. Left out, the steps are not kept.
 */
export function connectSpeech(window: BrowserWindow, dataDir: string, trusted: () => boolean, journal?: (step: VoiceStep, detail: Record<string, string | number | boolean>) => void): () => void {
  const dir = join(dataDir, 'speech')
  const bytes = SPEECH_FILES.reduce((sum, file) => sum + file.bytes, 0)
  let progress: number | undefined
  let preparing: Promise<void> | undefined
  let recognizer: OfflineRecognizer | undefined
  let recording: { id: string; cut: SpeechCut; started: number } | undefined
  let decoding = false
  const controller = new AbortController()
  const api: SpeechApi = {
    status: async () => ({ installed: SPEECH_FILES.every(file => existsSync(join(dir, file.name))), bytes, ...(progress === undefined ? {} : { progress }) }),
    ready: async () => {
      if (preparing) return preparing
      preparing = (async () => {
        let complete = 0
        try {
          for (const file of SPEECH_FILES) {
            await downloadVerified(file, join(dir, file.name), done => { progress = Math.min(99, Math.floor(100 * (complete + done) / bytes)) }, controller.signal)
            complete += file.bytes
          }
          const native = speechLibrary(await import('sherpa-onnx-node'))
          recognizer ??= await native.OfflineRecognizer.createAsync({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { whisper: { encoder: join(dir, SPEECH_FILES[0].name), decoder: join(dir, SPEECH_FILES[1].name), language: '', task: 'transcribe' }, tokens: join(dir, 'tiny-tokens.txt'), numThreads: 2, provider: 'cpu' } })
        } finally { progress = undefined; preparing = undefined }
      })()
      return preparing
    },
    start: async () => {
      const { Vad } = speechLibrary(await import('sherpa-onnx-node'))
      if (!recognizer || preparing || recording || decoding) throw new Error('Speech is not ready or another dictation is active.')
      const id = randomUUID()
      recording = { id, cut: new SpeechCut(new Vad(vadConfig(join(dir, 'silero_vad.onnx')), 65)), started: performance.now() }
      return id
    },
    pcm: async (id, samples) => {
      if (recording?.id !== id) throw new Error('This dictation has ended.')
      if (!(samples instanceof Float32Array) || samples.length > 4096 || !samples.every(value => Number.isFinite(value) && Math.abs(value) <= 1)) throw new Error('Invalid microphone audio.')
      return recording.cut.push(samples)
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
      if (preparing || recording || decoding) throw new Error('Wait for speech to finish before removing the model.')
      recognizer = undefined
      rmSync(dir, { recursive: true, force: true })
    },
  }
  for (const [name, handler] of Object.entries(api)) ipcMain.handle(`perkos:speech.${name}`, (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !trusted()) throw new Error('Speech is available only in this computer’s app window.')
    return (handler as (...args: unknown[]) => unknown)(...args)
  })
  return () => { controller.abort(); recording = undefined; for (const name of Object.keys(api)) ipcMain.removeHandler(`perkos:speech.${name}`) }
}
