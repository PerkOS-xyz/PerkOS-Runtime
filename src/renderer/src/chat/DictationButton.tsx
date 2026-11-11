import { useEffect, useRef, useState } from 'react'
import pcmWorkletUrl from './pcm-worklet.js?no-inline&url'
import { Mic } from 'lucide-react'

export function DictationButton({ onText }: { onText: (text: string) => void }) {
  // Rendered outside a window (server render in tests), there is no speech bridge.
  const api = typeof window === 'undefined' ? undefined : window.runtimeSpeech
  const [state, setState] = useState('')
  const [error, setError] = useState('')
  const [meter, setMeter] = useState({ level: 0, seconds: 0 })
  const active = useRef<{ id: string; context: AudioContext; stream: MediaStream; node: AudioWorkletNode; queue: Promise<void> } | undefined>(undefined)
  const alive = useRef(true)
  const busy = useRef(false)
  const release = () => {
    const session = active.current
    active.current = undefined
    if (session) { session.node.port.onmessage = null; session.node.disconnect(); session.stream.getTracks().forEach(track => track.stop()); void session.context.close() }
    return session
  }
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; const session = release(); if (session) void api?.cancel(session.id).catch(() => {}) }
  }, [])
  if (!api) return null
  const stop = async () => {
    const session = release()
    if (!session) return
    setState('Transcribing')
    try {
      // Drain captured frames before flushing VAD, including a manual stop.
      await session.queue
      const text = await api.stop(session.id)
      if (alive.current && text) onText(text)
    }
    catch (failure) { if (alive.current) setError(String(failure)) }
    finally { busy.current = false; if (alive.current) setState('') }
  }
  const start = async () => {
    if (active.current) return stop()
    if (busy.current) return
    busy.current = true
    setError('')
    setState('Getting speech ready')
    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    let id: string | undefined
    let preparing = true
    const timer = window.setInterval(() => { void api.status().then(status => { if (alive.current && preparing) setState(`Getting speech ready, ${status.progress ?? 0}%`) }).catch(() => {}) }, 300)
    try {
      // Permission is requested only after the person clicks. Downloads follow permission.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true }, video: false })
      if (!alive.current) { stream.getTracks().forEach(track => track.stop()); return }
      await api.ready()
      preparing = false
      window.clearInterval(timer)
      if (!alive.current) { stream.getTracks().forEach(track => track.stop()); return }
      context = new AudioContext({ sampleRate: 16000 })
      await context.audioWorklet.addModule(pcmWorkletUrl)
      await context.resume()
      id = await api.start()
      if (!alive.current) { await api.cancel(id); stream.getTracks().forEach(track => track.stop()); await context.close(); return }
      const node = new AudioWorkletNode(context, 'microphone-pcm')
      const session = { id, stream, context, node, queue: Promise.resolve() }
      active.current = session
      context.createMediaStreamSource(stream).connect(node)
      node.connect(context.destination) // The processor outputs silence.
      setState('Recording')
      let samples = 0
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        const pcm = event.data
        samples += pcm.length
        setMeter({ level: Math.min(1, Math.sqrt(pcm.reduce((sum, value) => sum + value * value, 0) / pcm.length) * 5), seconds: samples / 16000 })
        session.queue = session.queue.then(async () => {
          // Do not await stop here: it waits for this queue to drain.
          if (await api.pcm(session.id, pcm)) void stop()
        }).catch(async failure => {
          const session = release()
          if (session) await api.cancel(session.id).catch(() => {})
          if (alive.current) { setError(String(failure)); setState('') }
          busy.current = false
        })
      }
    } catch (failure) {
      stream?.getTracks().forEach(track => track.stop())
      if (context) void context.close()
      if (id) void api.cancel(id)
      if (alive.current) {
        setError(failure instanceof DOMException && (failure.name === 'NotAllowedError' || failure.name === 'PermissionDeniedError')
          ? 'Microphone access was denied. Allow microphone access for PerkOS in system privacy settings, then reopen the app.' : String(failure))
        setState('')
      }
      busy.current = false
    } finally { preparing = false; window.clearInterval(timer) }
  }
  return <span className="dictation">
    <button type="button" className="ghost" aria-label={state === 'Recording' ? 'Stop dictation' : 'Dictate'} aria-pressed={state === 'Recording'} disabled={state !== '' && state !== 'Recording'} onClick={() => void start()} title={error || 'Dictate on this computer'}>
      <Mic size={18} aria-hidden="true" />
      {state === 'Recording' ? <><meter min={0} max={1} value={meter.level} aria-label="Microphone level" /> {meter.seconds.toFixed(1)} s</> : state}
    </button>
    {error && <span role="alert">{error}</span>}
  </span>
}
