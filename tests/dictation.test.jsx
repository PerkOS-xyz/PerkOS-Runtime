// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MicrophoneTest } from '../src/renderer/src/settings/VoiceTests'
import { useLiveTalk } from '../src/renderer/src/chat/useLiveTalk'
import { setMicrophoneChoice } from '../src/renderer/src/chat/voice-settings'
import { DictationButton } from '../src/renderer/src/chat/DictationButton'

it('delivers queued PCM before manual stop and inserts text without sending', async () => {
  const calls = []
  const onText = vi.fn()
  const port = { onmessage: null, start: vi.fn() }
  const api = {
    ready: vi.fn(async () => {}),
    start: vi.fn(async () => 'recording'),
    pcm: vi.fn(async () => { calls.push('pcm'); return false }),
    stop: vi.fn(async () => { calls.push('stop'); return 'Editable transcript' }),
    cancel: vi.fn(async () => {}),
    status: vi.fn(async () => ({ installed: true, bytes: 1 })),
    remove: vi.fn(async () => {}),
  }
  const trackStop = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] })) } })
  vi.stubGlobal('AudioContext', class {
    audioWorklet = { addModule: async () => {} }
    destination = {}
    resume = async () => {}
    close = async () => {}
    createMediaStreamSource = () => ({ connect: () => {} })
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = port
    connect() {}
    disconnect() {}
  })
  window.runtimeSpeech = api
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => { root.render(createElement(DictationButton, { onText })) })
    const button = container.querySelector('button')
    await act(async () => { button.click() })
    expect(button.getAttribute('aria-pressed')).toBe('true')
    await act(async () => {
      port.onmessage({ data: new Float32Array(512) })
      port.onmessage({ data: new Float32Array(512) })
      button.click()
    })
    expect(calls).toEqual(['pcm', 'pcm', 'stop'])
    // The microphone's port was opened when it was made, so no frame waits in it for a later recording.
    expect(port.start).toHaveBeenCalledOnce()
    expect(onText).toHaveBeenCalledExactlyOnceWith('Editable transcript')
    expect(trackStop).toHaveBeenCalledOnce()
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
    delete window.runtimeSpeech
    vi.unstubAllGlobals()
  }
})

it.each(['test', 'dictation', 'live conversation'])('opens the selected microphone for %s', async use => {
  const { getUserMedia } = bridge()
  setMicrophoneChoice('usb-mic')
  const Live = () => {
    const talk = useLiveTalk({ name: 'Sparky', history: [], live: undefined, onDraft: vi.fn(), onSend: vi.fn() })
    return createElement('button', { onClick: talk.toggle }, 'Live')
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    const component = use === 'test' ? MicrophoneTest : use === 'dictation' ? DictationButton : Live
    await act(async () => { root.render(createElement(component, { onText: vi.fn() })) })
    const start = use === 'test' ? [...container.querySelectorAll('button')].find(button => button.textContent === 'Start the test')
      : container.querySelector('button')
    await act(async () => { start.click() })
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, deviceId: { exact: 'usb-mic' } }, video: false,
    })
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
    window.localStorage.clear()
    delete window.runtimeSpeech
    vi.unstubAllGlobals()
  }
})

it('uses the named default microphone if the chosen one has disappeared', async () => {
  const { getUserMedia } = bridge()
  setMicrophoneChoice('missing-mic')
  const track = { label: 'Built-in Microphone', stop: vi.fn() }
  getUserMedia.mockRejectedValueOnce(new DOMException('Disconnected', 'OverconstrainedError'))
    .mockResolvedValueOnce({ getTracks: () => [track], getAudioTracks: () => [track] })
  try {
    await held(async hold => {
      await act(async () => { hold.dictation.begin() })
      expect(getUserMedia).toHaveBeenCalledTimes(2)
      expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({ exact: 'missing-mic' })
      expect(getUserMedia.mock.calls[1][0].audio.deviceId).toBeUndefined()
      expect(hold.dictation.microphone).toBe('Built-in Microphone')
      expect(hold.dictation.microphoneFallback).toBe(true)
    })
  } finally { window.localStorage.clear() }
})

// The recording as something other than the button holds it: a live conversation starts it, drops it and hears it.
const { useDictation } = await import('../src/renderer/src/chat/useDictation')

/** A microphone and a speech bridge whose answers the test releases one by one. */
function bridge() {
  const waiting = { stop: [], pcm: [] }
  // Each microphone the window makes has a port of its own; `port` is the one of the newest.
  const ports = []
  const port = { get onmessage() { return ports.at(-1)?.onmessage ?? null }, set onmessage(handler) { if (ports.length > 0) ports.at(-1).onmessage = handler } }
  const trackStop = vi.fn()
  const api = {
    ready: vi.fn(async () => {}),
    start: vi.fn(async () => `recording-${api.start.mock.calls.length}`),
    pcm: vi.fn(() => new Promise((resolve, reject) => { waiting.pcm.push({ resolve, reject }) })),
    stop: vi.fn(() => new Promise(resolve => { waiting.stop.push(resolve) })),
    cancel: vi.fn(async () => {}),
    status: vi.fn(async () => ({ installed: true, bytes: 1 })),
    remove: vi.fn(async () => {}),
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Each microphone the window opens: its one track, which a test may end as an unplugged device does.
  const opened = []
  const getUserMedia = vi.fn(async () => {
    const track = Object.assign(new EventTarget(), { stop: trackStop, readyState: 'live' })
    opened.push(track)
    return { getTracks: () => [track] }
  })
  const closed = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('AudioContext', class { audioWorklet = { addModule: async () => {} }; destination = {}; resume = async () => {}; close = async () => { closed() }; createMediaStreamSource = () => ({ connect: () => {} }) })
  vi.stubGlobal('AudioWorkletNode', class { port = { onmessage: null, start: vi.fn() }; constructor() { ports.push(this.port) } connect() {} disconnect() {} })
  window.runtimeSpeech = api
  return { api, port, ports, waiting, trackStop, getUserMedia, opened, closed }
}

async function held(run) {
  const heard = vi.fn(); const failed = vi.fn()
  let dictation
  const drawn = { times: 0 }
  const Holder = () => { drawn.times += 1; dictation = useDictation(heard, failed); return createElement('output', null, `${dictation.state}|${dictation.error}`) }
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(createElement(Holder)) })
  const shown = () => container.querySelector('output').textContent
  let unmounted = false
  const unmount = async () => { unmounted = true; await act(async () => { root.unmount() }) }
  try { await run({ get dictation() { return dictation }, heard, failed, shown, unmount, drawn }) } finally {
    if (!unmounted) await unmount()
    container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals()
  }
}
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }

it.each(['ready', 'cancelled', 'unmounted'])('stops polling speech preparation when dictation is %s', async ending => {
  vi.useFakeTimers()
  const { api } = bridge()
  let ready
  api.ready.mockImplementation(() => new Promise(resolve => { ready = resolve }))
  const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  try {
    await held(async hold => {
      await advance(1_000)
      expect(api.status).not.toHaveBeenCalled()
      await act(async () => hold.dictation.begin())
      await advance(300)
      expect(api.status).toHaveBeenCalledOnce()
      if (ending === 'ready') await act(async () => ready())
      else if (ending === 'cancelled') await act(async () => hold.dictation.cancel())
      else await hold.unmount()
      await advance(1_000)
      expect(api.status).toHaveBeenCalledOnce()
      await act(async () => ready())
    })
  } finally {
    vi.useRealTimers()
  }
})

it('finishes the current recording when a kept microphone disconnects', async () => {
  const { opened, waiting, getUserMedia } = bridge()
  await held(async hold => {
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    const track = opened[0]
    track.readyState = 'ended'
    await act(async () => { track.dispatchEvent(new Event('ended')) })
    expect(hold.shown()).toBe('Transcribing|')
    await act(async () => { waiting.stop.shift()('') })
    await act(async () => { hold.dictation.begin() })
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(hold.shown()).toBe('Recording|')
  })
})

it('drops a recording, waits for the one being read before the next, and stays quiet about frames nobody waits for', async () => {
  const { api, port, waiting, trackStop } = bridge()
  await held(async (hold) => {
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    // The person stops it: it is being read.
    await act(async () => { hold.dictation.toggle() })
    await settle()
    expect(hold.shown()).toBe('Transcribing|')
    expect(api.stop).toHaveBeenCalledTimes(1)
    // Dropped while it is read, and started again at once: the next one waits its turn.
    await act(async () => { hold.dictation.cancel(); hold.dictation.begin() })
    await settle()
    expect(api.start).toHaveBeenCalledTimes(1)
    // The first is read at last: its words go nowhere, and only now does the second begin.
    await act(async () => { waiting.stop[0]('Words of the dropped recording') })
    await settle()
    expect(hold.heard).not.toHaveBeenCalled()
    expect(api.start).toHaveBeenCalledTimes(2)
    expect(hold.shown()).toBe('Recording|')

    // A frame arrives about thirty times a second: the level follows each one, and whoever holds the recording is
    // not drawn again for it. Only what reads the level is.
    const before = hold.drawn.times
    const seen = []
    const unwatch = hold.dictation.meter.subscribe(() => { seen.push(hold.dictation.meter.get().seconds) })
    await act(async () => { port.onmessage({ data: new Float32Array(512).fill(0.2) }) })
    expect(hold.drawn.times).toBe(before)
    expect(seen).toEqual([512 / 16000])
    expect(hold.dictation.meter.get().level).toBeGreaterThan(0)
    unwatch()
    await act(async () => { waiting.pcm[0].resolve(false) })
    await settle()
    waiting.pcm.length = 0
    api.pcm.mockClear()

    // Two frames arrive before the first is taken; the recording is dropped; the first then fails as the bridge
    // does for a recording that ended. Nothing is said, and the second frame is never sent.
    await act(async () => { port.onmessage({ data: new Float32Array(512) }); port.onmessage({ data: new Float32Array(512) }) })
    await act(async () => { hold.dictation.cancel() })
    await act(async () => { waiting.pcm[0].reject(new Error('This dictation has ended.')) })
    await settle()
    expect(api.pcm).toHaveBeenCalledTimes(1)
    expect(hold.failed).not.toHaveBeenCalled()
    expect(hold.shown()).toBe('|')
    expect(api.cancel).toHaveBeenCalledWith('recording-2')

    // Left while recording: the microphone closes and the recording is dropped.
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    const stopped = trackStop.mock.calls.length
    await hold.unmount()
    expect(trackStop.mock.calls.length).toBeGreaterThan(stopped)
    expect(api.cancel).toHaveBeenCalledWith('recording-3')
  })
})

it('keeps one microphone open across the recordings of a live conversation, and closes it when told or left', async () => {
  const { api, port, ports, waiting, trackStop, getUserMedia, opened, closed } = bridge()
  await held(async (hold) => {
    // By itself a dictation opens the microphone and closes it with the recording.
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    await act(async () => { hold.dictation.cancel() })
    expect([getUserMedia.mock.calls.length, trackStop.mock.calls.length, closed.mock.calls.length]).toEqual([1, 1, 1])

    // Kept: the first turn opens it, and it stays open when that turn is read.
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    await settle()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    await act(async () => { hold.dictation.toggle() })
    await settle()
    await act(async () => { waiting.stop[0]('First turn') })
    await settle()
    expect(hold.heard).toHaveBeenCalledExactlyOnceWith('First turn')
    expect(trackStop).toHaveBeenCalledTimes(1)
    // Between turns its frames go nowhere.
    expect(port.onmessage).toBeNull()
    // The second turn records from the same microphone, with no opening in between.
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(api.start).toHaveBeenCalledTimes(3)
    await act(async () => { port.onmessage({ data: new Float32Array(512) }) })
    expect(api.pcm).toHaveBeenLastCalledWith('recording-3', expect.any(Float32Array))
    await act(async () => { waiting.pcm[0].resolve(false) })
    // Dropped while kept (he was written to instead): still open.
    await act(async () => { hold.dictation.cancel() })
    expect(trackStop).toHaveBeenCalledTimes(1)

    // Its device went away between turns: the next turn opens a microphone again, and records from that one.
    opened.at(-1).readyState = 'ended'
    const gone = ports.at(-1)
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(getUserMedia).toHaveBeenCalledTimes(3)
    expect(trackStop).toHaveBeenCalledTimes(2)
    expect(hold.shown()).toBe('Recording|')
    expect(ports.at(-1)).not.toBe(gone)
    expect(gone.onmessage).toBeNull()
    expect(ports.every(each => each.start.mock.calls.length === 1)).toBe(true)
    api.pcm.mockClear()
    await act(async () => { ports.at(-1).onmessage({ data: new Float32Array(512) }) })
    expect(api.pcm).toHaveBeenCalledExactlyOnceWith('recording-4', expect.any(Float32Array))
    await act(async () => { waiting.pcm.at(-1).resolve(false) })

    // No longer kept while a turn records: it closes with that turn, not under it.
    await act(async () => { hold.dictation.keep(false) })
    expect(trackStop).toHaveBeenCalledTimes(2)
    await act(async () => { hold.dictation.cancel() })
    expect(trackStop).toHaveBeenCalledTimes(3)

    // No longer kept while nothing records: it closes at once.
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    await settle()
    await act(async () => { hold.dictation.cancel() })
    expect(trackStop).toHaveBeenCalledTimes(3)
    await act(async () => { hold.dictation.keep(false) })
    expect(trackStop).toHaveBeenCalledTimes(4)
    expect(closed).toHaveBeenCalledTimes(4)

    // Left while it is kept and idle: closed all the same.
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    await settle()
    await act(async () => { hold.dictation.cancel() })
    expect(getUserMedia).toHaveBeenCalledTimes(5)
    await hold.unmount()
    expect(trackStop).toHaveBeenCalledTimes(5)
  })
})

it('records nothing when the microphone is closed while a turn is still getting ready, and can start again', async () => {
  const { api, trackStop, getUserMedia } = bridge()
  await held(async (hold) => {
    let ready
    api.start.mockImplementationOnce(() => new Promise(resolve => { ready = resolve }))
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Getting speech ready|')
    // The conversation ended meanwhile: its microphone closes, and the turn that was starting records nothing.
    await act(async () => { hold.dictation.keep(false) })
    expect(trackStop).toHaveBeenCalledTimes(1)
    await act(async () => { ready('late') })
    await settle()
    expect(api.cancel).toHaveBeenCalledWith('late')
    expect(hold.shown()).toBe('|')
    expect(hold.failed).not.toHaveBeenCalled()
    // Not stuck: the next dictation opens a microphone of its own.
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    expect(getUserMedia).toHaveBeenCalledTimes(2)
  })
})

it('keeps the microphone of a turn that had already begun when it was told to keep it, as a conversation turning on does', async () => {
  const { waiting, trackStop, getUserMedia } = bridge()
  await held(async (hold) => {
    // The conversation starts listening first and says to keep the microphone a moment later.
    await act(async () => { hold.dictation.begin() })
    await settle()
    await act(async () => { hold.dictation.keep(true) })
    await act(async () => { hold.dictation.toggle() })
    await settle()
    await act(async () => { waiting.stop[0]('First turn') })
    await settle()
    expect(trackStop).not.toHaveBeenCalled()
    await act(async () => { hold.dictation.begin() })
    await settle()
    expect(hold.shown()).toBe('Recording|')
    expect(getUserMedia).toHaveBeenCalledOnce()
  })
})

it('opens a microphone again when the one it kept stopped running, as after the computer slept', async () => {
  const { trackStop, getUserMedia } = bridge()
  let state = 'running'
  vi.stubGlobal('AudioContext', class { audioWorklet = { addModule: async () => {} }; destination = {}; resume = async () => {}; close = async () => {}; createMediaStreamSource = () => ({ connect: () => {} }); get state() { return state } })
  await held(async (hold) => {
    await act(async () => { hold.dictation.keep(true); hold.dictation.begin() })
    await settle()
    await act(async () => { hold.dictation.cancel() })
    expect(trackStop).not.toHaveBeenCalled()
    // Still running: the same microphone records the next turn.
    await act(async () => { hold.dictation.begin() })
    await settle()
    await act(async () => { hold.dictation.cancel() })
    expect(getUserMedia).toHaveBeenCalledOnce()
    // It stopped running: it would record a turn that never ends, so it is closed and another is opened.
    state = 'suspended'
    await act(async () => { state = 'suspended'; hold.dictation.begin() })
    await settle()
    expect(trackStop).toHaveBeenCalledOnce()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
  })
})


it('says the voice model is downloading, how far it is and how big, and says nothing of a download when there is none', async () => {
  const { api } = bridge()
  await held(async (hold) => {
    let ready
    api.ready.mockImplementationOnce(() => new Promise(resolve => { ready = resolve }))
    // The files are there and only being loaded: no progress, and the line does not speak of a download.
    api.status.mockImplementation(async () => ({ installed: true, bytes: 671_220_638 }))
    await act(async () => { hold.dictation.begin() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(hold.shown()).toBe('Getting speech ready|')
    api.status.mockImplementation(async () => ({ installed: false, bytes: 671_220_638, progress: 12 }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(hold.shown()).toBe('Downloading the voice model, 12% of 671 MB|')
    await act(async () => { ready() })
    await settle()
    await act(async () => { hold.dictation.cancel() })
  })
})
