// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DictationButton } from '../src/renderer/src/chat/DictationButton'

it('delivers queued PCM before manual stop and inserts text without sending', async () => {
  const calls = []
  const onText = vi.fn()
  const port = { onmessage: null }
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
    expect(onText).toHaveBeenCalledExactlyOnceWith('Editable transcript')
    expect(trackStop).toHaveBeenCalledOnce()
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
    delete window.runtimeSpeech
    vi.unstubAllGlobals()
  }
})
