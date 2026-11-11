import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Vad } from 'sherpa-onnx-node'
import { PcmFrames, allowsMicrophone } from '../src/shared/speech'
import { SpeechCut, vadConfig } from '../src/main/speech-core'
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

  it('refuses a wrong pinned hash and deletes the partial file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perkos-speech-'))
    vi.stubGlobal('fetch', async () => new Response('wrong bytes'))
    try {
      const dest = join(dir, 'model.onnx')
      await expect(downloadVerified({ url: 'https://invalid.test/model', sha256: '0'.repeat(64) }, dest)).rejects.toThrow('checksum')
      expect(existsSync(dest)).toBe(false)
      expect(existsSync(`${dest}.part`)).toBe(false)
    } finally { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }) }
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
