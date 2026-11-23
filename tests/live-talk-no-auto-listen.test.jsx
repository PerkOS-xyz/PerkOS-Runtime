// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Conversation } from '../src/renderer/src/chat/Conversation'
import { speak } from '../src/renderer/src/chat/speak'

it.each([null, '1'])('leaves the microphone closed at launch and in a newly opened chat (saved Live: %s)', async savedLive => {
  const getUserMedia = vi.fn()
  const requestPermission = vi.fn(async () => 'granted')
  const start = vi.fn(async () => 'recording')
  const say = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('runtimeSpeech', { microphonePermission: requestPermission, start })
  vi.stubGlobal('navigator', { language: 'en-US', mediaDevices: { getUserMedia } })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(text) { this.text = text } })
  vi.stubGlobal('speechSynthesis', { speak: say, cancel: vi.fn() })
  window.localStorage.clear()
  if (savedLive !== null) window.localStorage.setItem('perkos.voice.live', savedLive)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const speaker = { id: 'sparky', name: 'Sparky', role: '', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
  const onSend = vi.fn()
  const show = (key, message) => act(async () => {
    const reply = message === undefined ? undefined : { role: 'assistant', content: message, at: 1 }
    root.render(<Conversation key={key} speaker={speaker} history={reply === undefined ? [] : [reply]}
      completed={reply} placeholder="Ask" empty={null} liveTalk onSend={onSend} onStop={() => {}} />)
  })
  const expectIdle = () => {
    expect(container.querySelector('.live-line')).toBeNull()
    expect(container.querySelector('button[aria-label="Dictate"]').getAttribute('aria-pressed')).toBe('false')
    expect(requestPermission).not.toHaveBeenCalled()
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  }
  const readAloud = async text => {
    const ended = vi.fn()
    await act(async () => {
      speak(text, ended)
      const [utterance] = say.mock.lastCall
      expect(utterance.text).toBe(text)
      utterance.onend()
    })
    expect(ended).toHaveBeenCalledOnce()
  }
  try {
    await show('home')
    expectIdle()
    await show('home', 'Welcome back.')
    await readAloud('Welcome back.')
    expectIdle()

    await show('project')
    expectIdle()
    await show('project', 'Your project is ready for review.')
    await readAloud('Your project is ready for review.')
    expectIdle()
    expect(window.localStorage.getItem('perkos.voice.live')).toBe(savedLive)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    window.localStorage.clear()
    vi.unstubAllGlobals()
  }
})
