import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import pcmWorkletUrl from './pcm-worklet.js?no-inline&url'

/** Dictation on this computer: one recording at a time, cut where the person stops speaking. */
export interface Dictation {
  /** False where there is no speech on this computer, such as a paired phone. */
  supported: boolean
  /** Empty when idle; otherwise what it is doing, in words the person reads. */
  state: string
  error: string
  /** How loud the microphone is and for how long it has recorded. Read with `useMeter`: it changes many times a second, and only what shows it should draw again. */
  meter: Meter
  /** Start, or stop and read what was said when it is recording. */
  toggle(): void
  /** Start when nothing is recording. */
  begin(): void
  /** Drop what is being recorded: nothing is read from it. */
  cancel(): void
}

export interface Meter {
  get(): { level: number; seconds: number }
  subscribe(listener: () => void): () => void
}

/** @returns the microphone's level and time, drawn again each time they change. */
export function useMeter(meter: Meter): { level: number; seconds: number } {
  return useSyncExternalStore(meter.subscribe, meter.get, meter.get)
}

/**
 * @param onHeard - called with what one recording said, and with nothing when it said nothing.
 * @param onFailed - called with the reason when a recording could not start or be read.
 */
export function useDictation(onHeard: (text: string) => void, onFailed?: (why: string) => void): Dictation {
  // Rendered outside a window (server render in tests), there is no speech bridge.
  const api = typeof window === 'undefined' ? undefined : window.runtimeSpeech
  const [state, setState] = useState('')
  const [error, setError] = useState('')
  // Kept outside the component's own state: a frame arrives about thirty times a second, and a conversation must not draw itself again for each.
  const level = useRef({ level: 0, seconds: 0 })
  const watching = useRef(new Set<() => void>())
  const meter = useRef<Meter>({
    get: () => level.current,
    subscribe: listener => { watching.current.add(listener); return () => { watching.current.delete(listener) } },
  })
  const setMeter = (next: { level: number; seconds: number }): void => { level.current = next; for (const listener of watching.current) listener() }
  const active = useRef<{ id: string; context: AudioContext; stream: MediaStream; node: AudioWorkletNode; queue: Promise<void>; dropped: boolean } | undefined>(undefined)
  // A recording being read: a new one waits for it, since the computer reads one at a time.
  const reading = useRef<Promise<void> | undefined>(undefined)
  const alive = useRef(true)
  const busy = useRef(false)
  // Each start has a number; a start that was cancelled, or outlived by a newer one, goes no further.
  const run = useRef(0)
  const heard = useRef(onHeard)
  heard.current = onHeard
  const failed = useRef(onFailed)
  failed.current = onFailed
  const release = () => {
    const session = active.current
    active.current = undefined
    if (session) { session.node.port.onmessage = null; session.node.disconnect(); session.stream.getTracks().forEach(track => track.stop()); void session.context.close() }
    return session
  }
  const fail = (failure: unknown): void => {
    const why = failure instanceof DOMException && (failure.name === 'NotAllowedError' || failure.name === 'PermissionDeniedError')
      ? 'Microphone access was denied. Allow microphone access for PerkOS in system privacy settings, then reopen the app.' : String(failure)
    setError(why)
    setState('')
    failed.current?.(why)
  }
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; const session = release(); if (session) void api?.cancel(session.id).catch(() => {}) }
  }, [])
  const stop = async () => {
    const session = release()
    if (!session || !api) return
    setState('Transcribing')
    const mine = run.current
    const read = (async () => {
      try {
        // Drain captured frames before flushing VAD, including a manual stop.
        await session.queue
        const text = await api.stop(session.id)
        // Cancelled while it was being read: nothing is read from it, and whoever started since owns the state.
        if (run.current !== mine) return
        busy.current = false
        if (alive.current) { setState(''); heard.current(text) }
      } catch (failure) {
        if (run.current !== mine) return
        busy.current = false
        if (alive.current) fail(failure)
      }
    })()
    reading.current = read
    await read
    if (reading.current === read) reading.current = undefined
  }
  const start = async () => {
    if (!api) return
    if (active.current) return stop()
    if (busy.current) return
    busy.current = true
    const mine = ++run.current
    const going = (): boolean => alive.current && run.current === mine
    setError('')
    setState('Getting speech ready')
    // The one before is still being read: this one starts when that is done.
    if (reading.current !== undefined) {
      await reading.current
      if (!going()) return
    }
    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    let id: string | undefined
    let preparing = true
    const timer = window.setInterval(() => { void api.status().then(status => { if (going() && preparing) setState(`Getting speech ready, ${status.progress ?? 0}%`) }).catch(() => {}) }, 300)
    try {
      // Permission is requested only after the person clicks. Downloads follow permission.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true }, video: false })
      if (!going()) { stream.getTracks().forEach(track => track.stop()); return }
      await api.ready()
      preparing = false
      window.clearInterval(timer)
      if (!going()) { stream.getTracks().forEach(track => track.stop()); return }
      context = new AudioContext({ sampleRate: 16000 })
      await context.audioWorklet.addModule(pcmWorkletUrl)
      await context.resume()
      id = await api.start()
      if (!going()) { await api.cancel(id); stream.getTracks().forEach(track => track.stop()); await context.close(); return }
      const node = new AudioWorkletNode(context, 'microphone-pcm')
      const session = { id, stream, context, node, queue: Promise.resolve(), dropped: false }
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
          // Dropped: what was still waiting to be sent is not sent.
          if (session.dropped) return
          // Do not await stop here: it waits for this queue to drain.
          // Only the recording that is still the one running is stopped by its own last frame.
          if (await api.pcm(session.id, pcm) && active.current === session) void stop()
        }).catch(async failure => {
          // A frame of a recording that was dropped fails where nobody waits for it.
          if (session.dropped) return
          const held = release()
          if (held) await api.cancel(held.id).catch(() => {})
          busy.current = false
          if (alive.current) fail(failure)
        })
      }
    } catch (failure) {
      stream?.getTracks().forEach(track => track.stop())
      if (context) void context.close()
      if (id) void api.cancel(id)
      if (run.current === mine) busy.current = false
      if (going()) fail(failure)
    } finally { preparing = false; window.clearInterval(timer) }
  }
  const cancel = (): void => {
    run.current += 1
    const session = release()
    if (session) { session.dropped = true; void api?.cancel(session.id).catch(() => {}) }
    busy.current = false
    if (alive.current) setState('')
  }
  return {
    supported: api !== undefined,
    state,
    error,
    meter: meter.current,
    toggle: () => void start(),
    begin: () => { if (active.current === undefined && !busy.current) void start() },
    cancel,
  }
}
