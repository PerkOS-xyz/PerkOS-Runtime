import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MIC_ACCESS_HELP, microphoneChoice, openMicrophone, SYSTEM_MIC } from './voice-settings'
import pcmWorkletUrl from './pcm-worklet.js?no-inline&url'

/** Dictation on this computer: one recording at a time, cut where the person stops speaking. */
export interface Dictation {
  /** False where there is no speech on this computer, such as a paired phone. */
  supported: boolean
  /** Empty when idle; otherwise what it is doing, in words the person reads. */
  state: string
  error: string
  microphone: string
  microphoneFallback: boolean
  microphoneDenied: boolean
  /** How loud the microphone is and for how long it has recorded. Read with `useMeter`: it changes many times a second, and only what shows it should draw again. */
  meter: Meter
  /** Start, or stop and read what was said when it is recording. */
  toggle(): void
  /** Start when nothing is recording. */
  begin(): void
  /** Drop what is being recorded: nothing is read from it. */
  cancel(): void
  /**
   * Keep the microphone open between recordings, or stop keeping it. A live conversation keeps it for all its
   * turns, so that the first words of a turn are not lost while a microphone opens; a single dictation opens it
   * and closes it. Stopping closes it at once when nothing is recording, else with the recording.
   */
  keep(on: boolean): void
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
  const [microphone, setMicrophone] = useState(SYSTEM_MIC)
  const [microphoneFallback, setMicrophoneFallback] = useState(false)
  const [microphoneDenied, setMicrophoneDenied] = useState(false)
  // Kept outside the component's own state: a frame arrives about thirty times a second, and a conversation must not draw itself again for each.
  const level = useRef({ level: 0, seconds: 0 })
  const watching = useRef(new Set<() => void>())
  const meter = useRef<Meter>({
    get: () => level.current,
    subscribe: listener => { watching.current.add(listener); return () => { watching.current.delete(listener) } },
  })
  const setMeter = (next: { level: number; seconds: number }): void => { level.current = next; for (const listener of watching.current) listener() }
  // The microphone as it is open now, and whether it stays open once a recording ends.
  const mic = useRef<{ stream: MediaStream; choice: string; context: AudioContext; node: AudioWorkletNode } | undefined>(undefined)
  const kept = useRef(false)
  const active = useRef<{ id: string; node: AudioWorkletNode; queue: Promise<void>; dropped: boolean; unwatch: () => void } | undefined>(undefined)
  // A recording being read: a new one waits for it, since the computer reads one at a time.
  const reading = useRef<Promise<void> | undefined>(undefined)
  const preparationPoll = useRef<number | undefined>(undefined)
  const alive = useRef(true)
  const busy = useRef(false)
  // Each start has a number; a start that was cancelled, or outlived by a newer one, goes no further.
  const run = useRef(0)
  const heard = useRef(onHeard)
  heard.current = onHeard
  const failed = useRef(onFailed)
  failed.current = onFailed
  const closeMic = (): void => {
    const open = mic.current
    mic.current = undefined
    if (open) { open.node.port.onmessage = null; open.node.disconnect(); open.stream.getTracks().forEach(track => track.stop()); void open.context.close() }
  }
  const release = () => {
    const session = active.current
    active.current = undefined
    // Its frames go nowhere from here on. The microphone closes with it, unless a live conversation keeps it.
    if (session) {
      session.unwatch()
      session.node.port.onmessage = null
    }
    if (!kept.current) closeMic()
    return session
  }
  const fail = (failure: unknown): void => {
    const denied = failure instanceof DOMException && ['NotAllowedError', 'PermissionDeniedError'].includes(failure.name)
    setMicrophoneDenied(denied)
    const why = denied ? `Microphone access was denied. ${MIC_ACCESS_HELP}` : String(failure)
    setError(why)
    setState('')
    failed.current?.(why)
  }
  useEffect(() => {
    alive.current = true
    // Leaving closes the microphone whoever kept it.
    return () => {
      alive.current = false
      window.clearInterval(preparationPoll.current)
      kept.current = false
      const session = release()
      closeMic()
      if (session) void api?.cancel(session.id).catch(() => {})
    }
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
    setMicrophoneDenied(false)
    setMeter({ level: 0, seconds: 0 })
    const choice = microphoneChoice()
    setState('Getting speech ready')
    // The one before is still being read: this one starts when that is done.
    if (reading.current !== undefined) {
      await reading.current
      if (!going()) return
    }
    // What this start opened and has not yet handed over: closed here if it goes no further.
    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    let id: string | undefined
    let timer: number | undefined
    const stopPolling = (): void => {
      window.clearInterval(timer)
      if (preparationPoll.current === timer) preparationPoll.current = undefined
      timer = undefined
    }
    const undo = (): void => { stream?.getTracks().forEach(track => track.stop()); if (context) void context.close(); stream = undefined; context = undefined }
    try {
      // A microphone kept from the turn before is used as it is. One whose device went away, or whose audio stopped
      // running (the computer slept, the output changed), is opened again: it would record a turn that never ends.
      if (mic.current !== undefined && (mic.current.choice !== choice || mic.current.stream.getTracks().some(track => track.readyState === 'ended') || ['closed', 'suspended', 'interrupted'].includes(mic.current.context.state))) closeMic()
      let open = mic.current
      if (open === undefined) {
        // Permission is requested only after the person clicks. Downloads follow permission.
        setMicrophoneFallback(false)
        const input = await openMicrophone(choice)
        stream = input.stream
        if (!going()) return undo()
        setMicrophone(stream.getAudioTracks?.()[0]?.label || SYSTEM_MIC)
        setMicrophoneFallback(input.fallback)
      }
      timer = preparationPoll.current = window.setInterval(() => {
        void api.status().then(status => {
          if (going() && timer !== undefined) setState(status.progress === undefined ? 'Getting speech ready'
            : `Downloading the voice model, ${status.progress}% of ${Math.round(status.bytes / 1_000_000)} MB`)
        }).catch(() => {})
      }, 300)
      await api.ready()
      stopPolling()
      if (!going()) return undo()
      if (open === undefined && stream !== undefined) {
        context = new AudioContext({ sampleRate: 16000 })
        await context.audioWorklet.addModule(pcmWorkletUrl)
        await context.resume()
        if (!going()) return undo()
        const made = new AudioWorkletNode(context, 'microphone-pcm')
        // Its frames are let through from now on, and dropped while nothing records. A port nobody opened keeps
        // every frame instead, and would hand them all at once to the first recording that listens.
        made.port.start()
        context.createMediaStreamSource(stream).connect(made)
        made.connect(context.destination) // The processor outputs silence.
        open = { stream, choice, context, node: made }
        mic.current = open
        // Handed over: from here the microphone is closed as a whole.
        stream = undefined
        context = undefined
      }
      id = await api.start()
      // Dropped meanwhile: whoever dropped it owns the state from here.
      if (!going() || open === undefined) { await api.cancel(id); if (!kept.current) closeMic(); return }
      // The microphone it was to record from was closed under it (the conversation ended): nothing is recorded.
      if (mic.current !== open) { await api.cancel(id); busy.current = false; setState(''); return }
      const node = open.node
      const tracks = open.stream.getTracks()
      const ended = (): void => { if (active.current === session) void stop() }
      const session = {
        id, node, queue: Promise.resolve(), dropped: false,
        unwatch: () => tracks.forEach(track => track.removeEventListener?.('ended', ended)),
      }
      tracks.forEach(track => track.addEventListener?.('ended', ended))
      active.current = session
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
      if (tracks.some(track => track.readyState === 'ended')) ended()
    } catch (failure) {
      undo()
      // A microphone that could not record is not kept: the next start opens it again.
      if (run.current === mine && active.current === undefined) closeMic()
      if (id) void api.cancel(id)
      if (run.current === mine) busy.current = false
      if (going()) fail(failure)
    } finally { stopPolling() }
  }
  const cancel = (): void => {
    run.current += 1
    window.clearInterval(preparationPoll.current)
    preparationPoll.current = undefined
    const session = release()
    if (session) { session.dropped = true; void api?.cancel(session.id).catch(() => {}) }
    busy.current = false
    if (alive.current) setState('')
  }
  return {
    supported: api !== undefined,
    state,
    error,
    microphone,
    microphoneFallback,
    microphoneDenied,
    meter: meter.current,
    toggle: () => void start(),
    begin: () => { if (active.current === undefined && !busy.current) void start() },
    cancel,
    keep: on => {
      kept.current = on
      // Nothing is recording: the microphone has no reason to stay open.
      if (!on && active.current === undefined) closeMic()
    },
  }
}
