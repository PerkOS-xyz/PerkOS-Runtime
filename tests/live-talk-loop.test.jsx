// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NodeChat } from '../src/renderer/src/nodes/NodeChat'
import { OnDevice } from '../src/renderer/src/remote/device'
import { RemoteProjectChat } from '../src/renderer/src/work/RemoteProjectChat'

// The microphone and the voice of this computer, as the conversation drives them.
const mic = { begin: vi.fn(), cancel: vi.fn(), toggle: vi.fn(), keep: vi.fn(), heard: undefined, failed: undefined, supported: true, error: '' }
const voice = { said: [], end: undefined, hushed: 0, can: true }
vi.mock('../src/renderer/src/chat/useDictation', () => ({
  useDictation: (onHeard, onFailed) => {
    mic.heard = onHeard; mic.failed = onFailed
    return { supported: mic.supported, state: '', error: mic.error, meter: { get: () => ({ level: 0, seconds: 0 }), subscribe: () => () => {} }, begin: mic.begin, cancel: mic.cancel, toggle: mic.toggle, keep: on => mic.keep(on) }
  },
}))
vi.mock('../src/renderer/src/chat/speak', () => ({
  canSpeak: () => voice.can,
  speak: (text, onEnd, onStep) => { voice.said.push(text); voice.end = onEnd; voice.step = onStep; return () => { voice.hushed += 1 } },
}))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const { Conversation } = await import('../src/renderer/src/chat/Conversation')
const { LiveStore, LiveStoreContext, useCompletedTurn, useLiveTurn } = await import('../src/renderer/src/chat/live-store')
const { HomeView } = await import('../src/renderer/src/home/HomeView')
const { SparkyPanel } = await import('../src/renderer/src/work/SparkyPanel')

const sparky = { id: 'sparky', name: 'Sparky', role: '', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
const turn = { turnId: 't', source: 'fake', text: '' }
let root
let container
let sent
let phases
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  Object.assign(mic, { begin: vi.fn(), cancel: vi.fn(), toggle: vi.fn(), keep: vi.fn(), supported: true, error: '' })
  Object.assign(voice, { said: [], end: undefined, hushed: 0, can: true })
  window.localStorage.clear()
  sent = vi.fn(); phases = []
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers() })

async function show(history, live, { key, ...more } = {}) {
  await act(async () => { root.render(<Conversation key={key} speaker={sparky} history={history} live={live} notice={more.notice} placeholder="Ask" empty={null} liveTalk onTalk={phase => phases.push(phase)} onSend={sent} onStop={() => {}} {...more} />) })
}
const button = (label) => container.querySelector(`button[aria-label="${label}"]`)
const line = () => container.querySelector('.live-line')?.textContent ?? ''
const press = async (element) => { await act(async () => { element.click() }) }
const hear = async (text) => { await act(async () => { mic.heard(text) }) }

it('starts Live by default and hands listening to a newly opened chat', async () => {
  vi.stubGlobal('runtimeSpeech', { microphonePermission: vi.fn(async () => 'granted') })
  const other = createRoot(document.createElement('div'))
  try {
    await show([])
    expect(button('Live conversation').getAttribute('aria-pressed')).toBe('true')
    expect(mic.begin).toHaveBeenCalled()
    await act(async () => {
      other.render(<Conversation speaker={sparky} history={[]} placeholder="Ask" empty={null} liveTalk onSend={sent} onStop={() => {}} />)
    })
    expect(mic.cancel).toHaveBeenCalled()
    expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
    expect(window.localStorage.getItem('perkos.voice.live')).toBeNull()
  } finally {
    act(() => other.unmount())
    vi.unstubAllGlobals()
  }
})

it.each(['not-determined', 'denied', 'unknown'])('checks %s permission without asking for the microphone', async permission => {
  const check = vi.fn(async () => permission)
  vi.stubGlobal('runtimeSpeech', { microphonePermission: check })
  try {
    await show([])
    expect(check).toHaveBeenCalledOnce()
    expect(mic.begin).not.toHaveBeenCalled()
    expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  } finally { vi.unstubAllGlobals() }
})

it('remembers turning Live off and on across chats', async () => {
  const check = vi.fn(async () => 'granted')
  vi.stubGlobal('runtimeSpeech', { microphonePermission: check })
  try {
    await show([], undefined, { key: 'first' })
    await press(button('Live conversation'))
    expect(window.localStorage.getItem('perkos.voice.live')).toBe('0')
    await show([], undefined, { key: 'next' })
    expect(check).toHaveBeenCalledOnce()
    expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
    await press(button('Live conversation'))
    expect(window.localStorage.getItem('perkos.voice.live')).toBe('1')
  } finally { vi.unstubAllGlobals() }
})

it.each([
  ['computer chat', node => <NodeChat node={node} bot={sparky} />],
  ['remote project chat', node => <RemoteProjectChat node={node} projectId="coffee" projectName="Coffee" />],
])('offers Live and Mute in the %s only in the app window', async (_name, chat) => {
  const node = { id: 'studio', name: 'Studio', state: 'online', queued: [] }
  vi.stubGlobal('perkos', {
    nodes: { call: async (_id, method) => method === 'chats.folder' ? undefined : [] },
    onEvent: () => () => {},
  })
  const showChat = onDevice => act(async () => {
    root.render(<OnDevice.Provider key={String(onDevice)} value={onDevice}>{chat(node)}</OnDevice.Provider>)
  })
  try {
    await showChat(false)
    expect(button('Dictate')).not.toBeNull()
    const live = button('Live conversation')
    expect(live.getAttribute('aria-pressed')).toBe('false')
    await press(live)
    expect(live.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.live-mute')).not.toBeNull()
    await showChat(true)
    expect(button('Dictate')).not.toBeNull()
    expect(button('Live conversation')).toBeNull()
    expect(container.querySelector('.live-mute')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('signs live and saved Home replies with the Sparky role and project', async () => {
  vi.stubGlobal('perkos', { desks: { list: async () => [] } })
  const history = [
    { role: 'assistant', content: 'Here is the plan.', source: 'fake', at: 0 },
    { role: 'assistant', content: 'Ready for review.', sparkyProjectName: 'Cafe site', at: 0 },
    { id: 'request-report-["request","docs","finished"]', role: 'assistant', content: 'Docs finished its part of "Update Home".', source: 'PerkOS Runtime', at: 0 },
  ]
  try {
    await act(async () => root.render(<HomeView profile={{ name: 'Ana' }} sparky={sparky} bots={[sparky]} orgs={[]} runtimes={[]} firstDay history={history} live={turn} onSend={sent} />))
    expect([...container.querySelectorAll('.msg-author')].map(label => label.firstChild.textContent)).toEqual([
      'Sparky Admin', 'Sparky PM · Cafe site', 'Sparky PM · Docs', 'Sparky Admin',
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('restores separate Home and project drafts after the renderer is recreated', async () => {
  const saved = new Map()
  const bridge = () => ({
    read: key => saved.get(key) ?? '',
    write: (key, text) => { saved.set(key, text); return true },
  })
  window.runtimeSparkyDrafts = bridge()
  const send = vi.fn().mockRejectedValueOnce(new Error('Try again')).mockResolvedValue({ turnId: 'sent' })
  window.perkos = {
    desks: { list: async () => [] },
    projects: { sparky: { history: async () => [], send } },
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => () => {},
  }
  const home = <HomeView profile={{ name: 'Ana' }} sparky={sparky} bots={[sparky]} orgs={[]} runtimes={[]} firstDay history={[]} onSend={sent} onModel={vi.fn()} />
  const panel = id => <SparkyPanel project={{ id, name: id }} sparky={sparky} tasks={[]} computers={1} onNotice={vi.fn()} onRead={vi.fn()} />
  const render = element => act(async () => root.render(element))
  const draft = () => container.querySelector('textarea').value
  try {
    await render(home)
    const box = container.querySelector('textarea')
    const composer = box.closest('.project-composer')
    const controls = [...composer.querySelectorAll('textarea, .send-go, select, .project-composer-voice button')]
    expect(box.rows).toBe(3)
    expect(controls[1].disabled).toBe(false)
    expect(controls[1].getAttribute('aria-disabled')).toBe('true')
    expect(controls.map(control => control.getAttribute('aria-label'))).toEqual([
      box.placeholder, 'Send', 'The model Sparky thinks with', 'Dictate', 'Live', 'Mute',
    ])
    expect(controls.slice(3).every(control => !box.closest('.composer-box').contains(control) && control.title)).toBe(true)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'A question for Home')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await render(panel('coffee'))
    const projectField = container.querySelector('.project-composer .composer-box .composer-row textarea')
    expect(projectField.rows).toBe(box.rows)
    expect(projectField.parentElement.className).toBe(box.parentElement.className)
    expect(draft()).toBe('')
    await hear('Coffee shop notes')
    await render(panel('bakery'))
    expect(draft()).toBe('')
    await hear('Bakery notes')

    act(() => root.unmount())
    window.runtimeSparkyDrafts = bridge()
    root = createRoot(container)
    await render(home)
    expect(draft()).toBe('A question for Home')
    await render(panel('bakery'))
    expect(draft()).toBe('Bakery notes')
    await render(panel('coffee'))
    expect(draft()).toBe('Coffee shop notes')
    await press(button('Send'))
    expect(draft()).toBe('Coffee shop notes')
    await press(button('Send'))
    expect(draft()).toBe('')
    expect(saved.get('project:coffee')).toBe('')
    expect(saved.get('home')).toBe('A question for Home')
  } finally {
    delete window.runtimeSparkyDrafts
    delete window.perkos
  }
})

it('leaves each step of the conversation in the journal, with how long things were and never the words', async () => {
  const kept = []
  window.runtimeSpeech = { note: vi.fn(async (step, detail) => { kept.push([step, detail]) }) }
  try {
    await show([])
    await press(button('Live conversation'))
    await hear('What needs me today?')
    const asked = [{ role: 'user', content: 'What needs me today?', at: 1 }]
    await show(asked, turn)
    await show([...asked, { role: 'assistant', content: 'Two tasks wait for your review.', at: 2 }], undefined)
    // How the saying went reaches the same journal.
    voice.step('speak-start', { language: 'en', voice: 'Samantha', waitedMs: 5 })
    await act(async () => { voice.end() })
    // A journal that cannot keep a note stops nothing, and leaves no failure behind for nobody to catch.
    const uncaught = vi.fn()
    process.on('unhandledRejection', uncaught)
    // A plain function: a spy would itself catch what it throws.
    let refused = 0
    window.runtimeSpeech.note = () => { refused += 1; return Promise.reject(new Error('The journal is full.')) }
    await hear('')
    expect(line()).toBe('Sparky heard nothing, so he stopped listening.')
    await new Promise(resolve => setTimeout(resolve, 20))
    process.off('unhandledRejection', uncaught)
    expect(refused).toBe(1)
    expect(uncaught).not.toHaveBeenCalled()
    expect(kept).toEqual([
      ['on', { from: 'off', to: 'listening', muted: false, voice: true }],
      ['heard', { from: 'listening', to: 'answering', chars: 20 }],
      ['sent', { chars: 20 }],
      ['answered', { from: 'answering', to: 'speaking', chars: 31, says: true }],
      ['speak-start', { language: 'en', voice: 'Samantha', waitedMs: 5 }],
      ['spoken', { from: 'speaking', to: 'listening' }],
    ])
    expect(JSON.stringify(kept)).not.toContain('needs me')
    expect(JSON.stringify(kept)).not.toContain('review')
  } finally { delete window.runtimeSpeech }
})

it('notes in the journal when he is hushed half way and when the conversation is left', async () => {
  const kept = []
  window.runtimeSpeech = { note: async (step, detail) => { kept.push([step, detail]) } }
  try {
    await show([])
    await press(button('Live conversation'))
    await hear('What needs me today?')
    const asked = [{ role: 'user', content: 'What needs me today?', at: 1 }]
    await show(asked, turn)
    const answered = [...asked, { role: 'assistant', content: 'Two tasks wait for your review.', at: 2 }]
    await show(answered, undefined)
    expect(line()).toBe('Sparky is speaking.')
    // Another answer starts while he speaks: he is hushed, and the journal says why his saying has no end.
    await show(answered, turn)
    expect(voice.hushed).toBe(1)
    expect(kept.at(-1)).toEqual(['asked', { from: 'speaking', to: 'answering' }])
    // The person leaves the page with the conversation on.
    act(() => root.unmount())
    expect(kept.at(-1)).toEqual(['off', { from: 'answering', to: 'off', left: true }])
    root = createRoot(container)
  } finally { delete window.runtimeSpeech }
})

it('listens, sends what was said, speaks the answer and listens again', async () => {
  await show([])
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  expect(mic.begin).not.toHaveBeenCalled()

  await press(button('Live conversation'))
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('true')
  expect(mic.begin).toHaveBeenCalled()
  expect(line()).toBe('Sparky is listening. Speak, then pause.')

  await hear('What needs me today?')
  // Sent at once, not left in the box.
  expect(sent).toHaveBeenCalledExactlyOnceWith('What needs me today?')
  expect(container.querySelector('textarea').value).toBe('')
  expect(line()).toBe('Sparky is answering.')

  // The turn runs, then ends with the answer on the page.
  const asked = [{ role: 'user', content: 'What needs me today?', at: 1 }]
  await show(asked, turn)
  expect(voice.said).toEqual([])
  await show([...asked, { role: 'assistant', content: 'Two tasks wait for **your** review.', at: 2 }], undefined)
  expect(voice.said).toEqual(['Two tasks wait for your review.'])
  expect(line()).toBe('Sparky is speaking.')

  const listened = mic.begin.mock.calls.length
  await act(async () => { voice.end() })
  expect(mic.begin.mock.calls.length).toBeGreaterThan(listened)
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  expect(phases.filter((phase, index) => phase !== phases[index - 1])).toEqual(['off', 'listening', 'answering', 'speaking', 'listening'])
})

it('starts and stops Home Live and mutes fast replies without stopping listening', async () => {
  const store = new LiveStore()
  const chatId = sparky.id
  const event = { chatId, botId: sparky.id, turnId: 'fast' }
  const start = () => store.handle({ ...event, type: 'turn/start', source: 'fake' })
  const finish = content => store.handle({ ...event, type: 'turn/done', message: { role: 'assistant', content, at: 2 } })
  // There may already be a completed reply when Home opens.
  start()
  finish('An old reply.')

  function Home() {
    const live = useLiveTurn(chatId)
    const completed = useCompletedTurn(chatId)
    const [history, setHistory] = React.useState([])
    return <HomeView profile={{ name: 'Ana' }} sparky={sparky} bots={[sparky]} orgs={[]} runtimes={[]} firstDay history={history} live={live} completed={completed} onSend={content => {
      sent(content)
      setHistory([{ role: 'user', content, at: 1 }])
    }} />
  }
  window.perkos = { desks: { list: async () => [] } }
  try {
    await act(async () => { root.render(<LiveStoreContext.Provider value={store}><Home /></LiveStoreContext.Provider>) })
    const face = container.querySelector('.home-sparky-face')
    const wave = () => container.querySelector('.home-sparky-wave')
    expect(face.dataset.talk).toBe('off')
    expect(face.querySelector('img[alt="Sparky"]').getAttribute('src')).toContain('sparky-head.webp')
    expect(face.querySelector('.home-sparky-glow')).not.toBeNull()
    expect(wave()).toBeNull()
    const box = container.querySelector('.home-sparky .composer-box')
    const voiceButtons = box.nextElementSibling
    const talk = voiceButtons.querySelector('button[role="switch"]')
    const mute = voiceButtons.querySelector('button.live-mute')
    expect(box.querySelector('textarea')).not.toBeNull()
    expect(talk.textContent).toBe('Live')
    expect(talk.getAttribute('aria-checked')).toBe('false')
    expect(mute.textContent).toBe('Mute')
    expect(mute.getAttribute('aria-pressed')).toBe('false')
    expect(mic.begin).not.toHaveBeenCalled()

    await press(talk)
    expect(talk.getAttribute('aria-checked')).toBe('true')
    expect(mic.begin).toHaveBeenCalled()
    expect(face.dataset.talk).toBe('listening')
    expect(wave()).toBeNull()
    await hear('Hello Sparky')
    expect(sent).toHaveBeenCalledExactlyOnceWith('Hello Sparky')
    expect(container.querySelector('.home-sparky-heard').textContent).toBe('You said Hello Sparky')
    expect(face.dataset.talk).toBe('answering')
    expect(wave()).toBeNull()
    expect(voice.said).toEqual([])

    await act(async () => {
      start()
      finish('Hello back. Would you like to start a project?')
    })
    expect(voice.said).toEqual(['Hello back. Would you like to start a project?'])
    expect(container.querySelector('.home-sparky-reply').textContent).toBe(voice.said[0])
    expect(face.dataset.talk).toBe('speaking')
    await press(mute)
    expect(mute.getAttribute('aria-pressed')).toBe('true')
    expect(voice.hushed).toBe(1)
    expect(face.dataset.talk).toBe('listening')

    await hear('Keep going')
    await act(async () => {
      start()
      finish('A silent reply.')
    })
    expect(voice.said).toEqual(['Hello back. Would you like to start a project?'])
    expect(face.dataset.talk).toBe('listening')

    mic.cancel.mockClear()
    await press(talk)
    expect(talk.getAttribute('aria-checked')).toBe('false')
    expect(face.dataset.talk).toBe('off')
    expect(mic.cancel).toHaveBeenCalled()
    expect(mic.keep).toHaveBeenLastCalledWith(false)
  } finally { delete window.perkos }
})

it('keeps dictation as it was while no live conversation is on: words land in the box, unsent', async () => {
  await show([])
  await hear('Draft this')
  await hear('and this')
  expect(container.querySelector('textarea').value).toBe('Draft this and this')
  expect(sent).not.toHaveBeenCalled()
})

it('answers in text only when muted, and remembers it', async () => {
  await show([])
  // His voice matters only while the conversation is on: the button comes with it.
  expect(button('Voice on. Press to mute Sparky')).toBeNull()
  await press(button('Live conversation'))
  // On, and the button says so in words, not only with a picture.
  expect(button('Voice on. Press to mute Sparky').textContent).toBe('Voice on')
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  await press(button('Voice on. Press to mute Sparky'))
  // Off: the button says it, and so does the line, since an answer nobody hears looks like a voice that failed.
  expect(button('Voice off. Press to hear Sparky').textContent).toBe('Voice off')
  expect(button('Voice off. Press to hear Sparky').dataset.voice).toBe('off')
  expect(line()).toBe('Sparky is listening. Speak, then pause. Voice off: Sparky answers in text.')
  expect(window.localStorage.getItem('perkos.live-talk.muted')).toBe('1')
  await hear('Hello')
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  const listened = mic.begin.mock.calls.length
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'Hi.', at: 2 }], undefined)
  expect(voice.said).toEqual([])
  expect(mic.begin.mock.calls.length).toBeGreaterThan(listened)
})

it('stops talking and listening the moment it is turned off, muted or left', async () => {
  await show([])
  await press(button('Live conversation'))
  await hear('Hello')
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'A long answer.', at: 2 }], undefined)
  expect(line()).toBe('Sparky is speaking.')

  // Muted while he speaks: he stops, and listens.
  await press(button('Voice on. Press to mute Sparky'))
  expect(voice.hushed).toBe(1)
  expect(line()).toBe('Sparky is listening. Speak, then pause. Voice off: Sparky answers in text.')
  // Turned back on with the same button: the line no longer says it is off.
  await press(button('Voice off. Press to hear Sparky'))
  expect(line()).toBe('Sparky is listening. Speak, then pause.')

  await press(button('Live conversation'))
  expect(mic.cancel).toHaveBeenCalled()
  expect(line()).toBe('')
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  // Words that arrive late are not sent.
  await hear('Too late')
  expect(sent).toHaveBeenCalledOnce()
})

it('ends on a silent round, on a failure, and when no answer ever starts', async () => {
  vi.useFakeTimers()
  await show([])
  await press(button('Live conversation'))
  await hear('')
  expect(line()).toBe('Sparky heard nothing, so he stopped listening.')
  expect(sent).not.toHaveBeenCalled()
  // Nothing went wrong: it reads as a status.
  expect(container.querySelector('.live-line').getAttribute('role')).toBe('status')

  await press(button('Live conversation'))
  await act(async () => { mic.failed('Microphone access was denied.') })
  expect(line()).toBe('Microphone access was denied.')
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  // Something went wrong: it reads as an error.
  expect(container.querySelector('.live-line').getAttribute('role')).toBe('alert')
  expect(container.querySelector('.live-line').dataset.failed).toBe('true')

  await press(button('Live conversation'))
  await hear('Hello')
  expect(line()).toBe('Sparky is answering.')
  await act(async () => { vi.advanceTimersByTime(21_000) })
  expect(line()).toBe('Sparky did not answer, so the live conversation stopped.')
})

it('speaks only the answer to what was just said', async () => {
  const before = [{ role: 'user', content: 'Earlier', at: 1 }, { role: 'assistant', content: 'An earlier answer.', at: 2 }]
  await show(before)
  await press(button('Live conversation'))
  await hear('Hello')
  // The message is on the page and no turn has begun: the earlier answer, or one that lands from elsewhere, is not his reply.
  await show([...before, { role: 'user', content: 'Hello', at: 3 }], undefined)
  await show([...before, { role: 'user', content: 'Hello', at: 3 }, { role: 'assistant', content: 'A note from elsewhere.', at: 4 }], undefined)
  expect(voice.said).toEqual([])
  expect(line()).toBe('Sparky is answering.')
  await show([...before, { role: 'user', content: 'Hello', at: 3 }, { role: 'assistant', content: 'A note from elsewhere.', at: 4 }], turn)
  await show([...before, { role: 'user', content: 'Hello', at: 3 }, { role: 'assistant', content: 'A note from elsewhere.', at: 4 }, { role: 'assistant', content: 'Hello to you.', at: 5 }], undefined)
  expect(voice.said).toEqual(['Hello to you.'])
})

it('is not turned on in the middle of an answer, and never sends into one', async () => {
  // Typed, and Sparky is answering: the button waits.
  await show([{ role: 'user', content: 'Typed', at: 1 }], turn)
  expect(button('Live conversation').disabled).toBe(true)
  await press(button('Live conversation'))
  expect(mic.begin).not.toHaveBeenCalled()
  await show([{ role: 'user', content: 'Typed', at: 1 }, { role: 'assistant', content: 'The answer to what was typed.', at: 2 }], undefined)
  expect(voice.said).toEqual([])
  expect(button('Live conversation').disabled).toBe(false)

  // On, listening; an answer begins some other way and the words of the round that was open arrive after it:
  // they go in the box, not into that answer.
  await press(button('Live conversation'))
  await show([{ role: 'user', content: 'From elsewhere', at: 3 }], turn)
  await hear('Spoken into the answer')
  expect(sent).not.toHaveBeenCalled()
  expect(container.querySelector('textarea').value).toBe('Spoken into the answer')
})

it('closes the microphone when an answer begins some other way, and speaks that answer', async () => {
  await show([])
  await press(button('Live conversation'))
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  // A quick start on the page, or another window, asked: no words went through the box.
  const asked = [{ role: 'user', content: 'What needs me today?', at: 1 }]
  await show(asked, turn)
  expect(mic.cancel).toHaveBeenCalled()
  expect(line()).toBe('Sparky is answering.')
  await show([...asked, { role: 'assistant', content: 'Two tasks wait for you.', at: 2 }], undefined)
  expect(voice.said).toEqual(['Two tasks wait for you.'])
  // And while he speaks, another one begins: he stops talking and answers that.
  await show([...asked, { role: 'assistant', content: 'Two tasks wait for you.', at: 2 }, { role: 'user', content: 'And tomorrow?', at: 3 }], turn)
  expect(voice.hushed).toBe(1)
  expect(line()).toBe('Sparky is answering.')
})

it('ends when the answer goes wrong, with the microphone closed', async () => {
  await show([])
  await press(button('Live conversation'))
  await hear('Hello')
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  const listened = mic.begin.mock.calls.length
  await show([{ role: 'user', content: 'Hello', at: 1 }], undefined, { notice: 'The model is not running.' })
  expect(line()).toBe('Sparky could not answer, so the live conversation stopped.')
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  expect(mic.begin.mock.calls.length).toBe(listened)
})

it('ends on anything new that goes wrong, whatever he was doing, and not on old news or a stop', async () => {
  // An error that was already showing when the conversation is turned on is old news.
  await show([], undefined, { notice: 'An earlier answer failed.' })
  await press(button('Live conversation'))
  await hear('Hello')
  expect(line()).toBe('Sparky is answering.')
  // The answer stops half way and the failure arrives a moment later, when he is already listening again.
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'Half an ans', partial: true, at: 2 }], undefined)
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'Half an ans', partial: true, at: 2 }], undefined, { notice: 'The model stopped answering.' })
  expect(line()).toBe('Sparky could not answer, so the live conversation stopped.')
  expect(mic.cancel).toHaveBeenCalled()

  // The person stops an answer before it has any words: that is not a failure, and he listens again.
  await press(button('Live conversation'))
  await hear('Again')
  await show([{ role: 'user', content: 'Again', at: 3 }], turn, { notice: undefined })
  await show([{ role: 'user', content: 'Again', at: 3 }], undefined, { notice: 'Stopped.' })
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('true')
})

it('stops talking when the conversation is left', async () => {
  await show([])
  await press(button('Live conversation'))
  await hear('Hello')
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'A long answer.', at: 2 }], undefined)
  expect(line()).toBe('Sparky is speaking.')
  act(() => root.unmount()); root = createRoot(container)
  expect(voice.hushed).toBe(1)
})

it('goes back to listening when the answer was stopped', async () => {
  vi.useFakeTimers()
  await show([])
  await press(button('Live conversation'))
  await hear('Hello')
  await show([{ role: 'user', content: 'Hello', at: 1 }], turn)
  await show([{ role: 'user', content: 'Hello', at: 1 }, { role: 'assistant', content: 'Half an ans', partial: true, at: 2 }], undefined)
  expect(voice.said).toEqual([])
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
})

it('lets the person write while it is on, and offers nothing where the computer cannot listen', async () => {
  await show([], undefined, { foot: <i data-probe="foot" /> })
  // What a page puts inside the box sits in it, under the words.
  expect(container.querySelector('.composer-box[data-foot="true"] > .composer-foot > [data-probe="foot"]')).not.toBeNull()
  await press(button('Live conversation'))
  const box = container.querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box, 'Typed instead')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
  // Send is an arrow, named for those who cannot see it.
  expect(button('Send').textContent).toBe('')
  await press(button('Send'))
  expect(sent).toHaveBeenCalledExactlyOnceWith('Typed instead')
  expect(mic.cancel).toHaveBeenCalled()
  expect(line()).toBe('Sparky is answering.')

  act(() => root.unmount()); root = createRoot(container)
  mic.supported = false
  await show([])
  expect(button('Live conversation')).toBeNull()

  // No voice on this computer: it can still listen. With the conversation on there is nothing to mute, and the
  // line says why no answer is heard instead of speaking of a switch that is not there.
  act(() => root.unmount()); root = createRoot(container)
  mic.supported = true; voice.can = false
  await show([])
  await press(button('Live conversation'))
  expect(button('Voice on. Press to mute Sparky')).toBeNull()
  expect(button('Voice off. Press to hear Sparky')).toBeNull()
  expect(line()).toBe('Sparky is listening. Speak, then pause. This computer has no voice, so Sparky answers in text.')
})

it('keeps the voice off for a person who turned it off before', async () => {
  window.localStorage.setItem('perkos.live-talk.muted', '1')
  await show([])
  await press(button('Live conversation'))
  expect(button('Voice off. Press to hear Sparky').textContent).toBe('Voice off')
  expect(line()).toBe('Sparky is listening. Speak, then pause. Voice off: Sparky answers in text.')
  // And back on with one press, kept for the next time.
  await press(button('Voice off. Press to hear Sparky'))
  expect(button('Voice on. Press to mute Sparky').textContent).toBe('Voice on')
  expect(line()).toBe('Sparky is listening. Speak, then pause.')
  expect(window.localStorage.getItem('perkos.live-talk.muted')).toBe('0')
})

it('says once why the microphone failed: on the live line when a live conversation stopped, beside the button otherwise', async () => {
  await show([])
  const beside = () => container.querySelector('.dictation [role="alert"]')?.textContent
  // A dictation that failed with no live conversation on: the reason sits beside the button.
  mic.error = 'Speech could not start.'
  await show([])
  expect(line()).toBe('')
  expect(beside()).toBe('Speech could not start.')
  // A live conversation that the same failure stopped says it on its own line, and only there.
  await press(button('Live conversation'))
  await act(async () => { mic.failed('Speech could not start.') })
  expect(button('Live conversation').getAttribute('aria-pressed')).toBe('false')
  expect(line()).toBe('Speech could not start.')
  expect(beside()).toBeUndefined()
  expect(container.textContent.split('Speech could not start.')).toHaveLength(2)
  expect(button('Dictate').getAttribute('title')).toBe('Speech could not start.')
})

it('keeps one microphone for the whole conversation, and lets it go however the conversation ends', async () => {
  const kept = () => mic.keep.mock.calls.at(-1)?.[0]
  await show([])
  // No conversation: a dictation in the box opens and closes its own microphone.
  expect(kept()).toBe(false)
  await press(button('Live conversation'))
  expect(kept()).toBe(true)
  // Through a whole turn it is kept: while he answers and while he speaks.
  await hear('What needs me today?')
  const asked = [{ role: 'user', content: 'What needs me today?', at: 1 }]
  await show(asked, turn)
  await show([...asked, { role: 'assistant', content: 'Two tasks wait for your review.', at: 2 }], undefined)
  expect(line()).toBe('Sparky is speaking.')
  await act(async () => { voice.end() })
  expect(mic.keep.mock.calls.filter(([on]) => on === false)).toHaveLength(1)
  expect(kept()).toBe(true)
  // Turned off by the person.
  await press(button('Live conversation'))
  expect(kept()).toBe(false)
  // Ended by a silent round.
  await press(button('Live conversation'))
  expect(kept()).toBe(true)
  await hear('')
  expect(line()).toBe('Sparky heard nothing, so he stopped listening.')
  expect(kept()).toBe(false)
  // Ended by a failure of the microphone.
  await press(button('Live conversation'))
  expect(kept()).toBe(true)
  await act(async () => { mic.failed('The microphone went away.') })
  expect(kept()).toBe(false)
})



it('speaks the workload summary when a spoken request finishes with a dashboard card', async () => {
  const store = new LiveStore()
  const chatId = 'sparky-p'
  const question = 'How much is each machine juggling?'
  const summary = 'Here is the current workload across your computers.'
  await show([])
  await press(button('Live conversation'))
  await hear(question)
  expect(sent).toHaveBeenCalledExactlyOnceWith(question)

  const start = { chatId, botId: 'sparky', turnId: 'workload', type: 'turn/start', source: 'fake' }
  const message = { id: start.turnId, role: 'assistant', at: 2, content: summary, card: { kind: 'workload', charts: [] } }
  store.handle(start)
  expect(store.handle({ ...start, type: 'turn/done', message })).toBe(true)
  expect(store.get(chatId)).toBeUndefined()
  await show([{ role: 'user', content: question, at: 1 }, message], undefined, { completed: store.completed.get(chatId) })
  expect(voice.said).toEqual([summary])
})

it('passes the spoken reply with the answer’s id and speaks the direct result without another model turn', async () => {
  const onSpokenSend = vi.fn((text, id) => text === 'Yes.' && id === 'proposal' ? 'result-proposal' : undefined)
  await show([], undefined, { onSpokenSend })
  await press(button('Live conversation'))
  await hear('Close this cycle')
  expect(sent).toHaveBeenCalledExactlyOnceWith('Close this cycle')
  const asked = [{ role: 'user', content: 'Close this cycle', at: 1 }]
  await show(asked, turn, { onSpokenSend })
  const replied = [...asked, { id: 'proposal', role: 'assistant', content: 'The full proposal is on the card.', at: 2,
    card: { kind: 'proposal', available: true, intro: '', rows: [{ label: 'Close Cycle 2', details: [] }] } }]
  await show(replied, undefined, { onSpokenSend })
  const recordings = mic.begin.mock.calls.length
  expect(button('Dictate').disabled).toBe(true)
  await hear('Yes.')
  expect(onSpokenSend).not.toHaveBeenCalled()
  expect(container.querySelector('textarea').value).toBe('')
  expect(mic.begin).toHaveBeenCalledTimes(recordings)
  await act(async () => voice.end())
  expect(mic.begin.mock.calls.length).toBeGreaterThan(recordings)
  await hear('Yes.')
  expect(onSpokenSend).toHaveBeenLastCalledWith('Yes.', 'proposal')
  expect(sent).toHaveBeenCalledTimes(1)
  const news = [...replied, { id: 'news', role: 'assistant', content: 'Other board news.', at: 3 }]
  await show(news, undefined, { onSpokenSend })
  expect(voice.said).toEqual(['Should I close Cycle 2?'])
  await show([...news, { id: 'result-proposal', role: 'assistant', content: 'Done: Close Cycle 2.', at: 4 }], undefined, { onSpokenSend })
  expect(voice.said).toEqual(['Should I close Cycle 2?', 'Done: Close Cycle 2.'])
})

it.each([
  ['Go ahead!', true],
  ['¡Sí!', true],
  ['No', false],
  ['Yes, but change the priority', 'model'],
  ['', undefined],
  ['Yes', undefined, true],
])('handles the board proposal reply %j (decision %j, failed playback %j)', async (reply, accept, playbackFailed) => {
  const listeners = new Set()
  const store = new LiveStore()
  const chatId = 'sparky-p'
  const project = { id: 'p', name: 'Coffee shop' }
  const proposal = {
    id: 'proposal', role: 'assistant', at: 2, content: 'Full proposal with before and after values.',
    card: { kind: 'proposal', available: true, intro: reply === '¡Sí!' ? 'Puedo cerrar el ciclo.' : '', rows: [{ label: 'Close Cycle 2', details: [] }] },
  }
  const decideProposal = vi.fn().mockResolvedValue(undefined)
  window.runtimeLifecycle = {}
  window.perkos = {
    projects: { sparky: { history: vi.fn().mockResolvedValue([]), send: sent.mockResolvedValue({ turnId: 'proposal' }), decideProposal } },
    coordination: { get: vi.fn().mockResolvedValue({ messages: [] }) },
    onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  function Panel() {
    return <SparkyPanel project={project} sparky={sparky} tasks={[]} computers={1} live={useLiveTurn(chatId)} completed={useCompletedTurn(chatId)} onNotice={vi.fn()} onRead={vi.fn()} />
  }
  try {
    await act(async () => root.render(<LiveStoreContext.Provider value={store}><Panel /></LiveStoreContext.Provider>))
    await press(button('Live conversation'))
    await hear('Close this cycle')
    await act(async () => {
      const start = { chatId, botId: 'sparky', turnId: 'proposal', type: 'turn/start', source: 'fake' }
      const done = { ...start, type: 'turn/done', message: proposal }
      store.handle(start)
      store.handle(done)
      listeners.forEach(listener => listener(done))
    })
    expect(voice.said).toEqual([reply === '¡Sí!' ? '¿Confirmas los cambios de la tarjeta?' : 'Should I close Cycle 2?'])
    await hear('yes')
    expect(sent).toHaveBeenCalledExactlyOnceWith('p', 'Close this cycle')
    expect(decideProposal).not.toHaveBeenCalled()
    await act(async () => {
      if (playbackFailed) voice.step('speak-error', { code: 'audio-hardware' })
      voice.end()
    })
    await hear(reply)
    if (accept === undefined) {
      expect(sent).toHaveBeenCalledExactlyOnceWith('p', 'Close this cycle')
      expect(decideProposal).not.toHaveBeenCalled()
      const doIt = container.querySelector('.sparky-proposal-buttons .primary')
      expect(doIt.disabled).toBe(false)
      await press(doIt)
      expect(decideProposal).toHaveBeenCalledExactlyOnceWith('p', 'proposal', true, 'button')
    } else {
      expect(decideProposal).not.toHaveBeenCalled()
      expect(sent).toHaveBeenCalledTimes(2)
      if (accept === 'model') expect(sent).toHaveBeenLastCalledWith('p', reply)
      else expect(sent).toHaveBeenLastCalledWith('p', reply, 'proposal')
    }
  } finally {
    delete window.perkos
    delete window.runtimeLifecycle
  }
})
