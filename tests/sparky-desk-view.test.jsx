// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import React, { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sparkyHead from '../src/renderer/src/avatars/sparky-head.webp'
import { SparkyPanel } from '../src/renderer/src/work/SparkyPanel'
import { LiveStore, LiveStoreContext, useLiveTurn } from '../src/renderer/src/chat/live-store'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import * as cards from '../src/renderer/src/work/SparkyCards'
import * as timestamps from '../src/renderer/src/chat/message-time'
import { HomeView } from '../src/renderer/src/home/HomeView'
import { SparkyUpdate } from '../src/renderer/src/nodes/LocalUpdate'
import * as recap from '../src/shared/recap'
import { sparkyAvailability } from '../src/shared/sparky-recovery'
import { reviewAgainRevision } from '../src/shared/review'
import { sparkyStatus } from '../src/shared/sparky-status'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const NOW = 1_800_000_000_000
const project = { id: 'p', orgId: 'o', name: 'Coffee shop', goal: '', review: 'reviewer', createdAt: 0, updatedAt: 0 }
const sparky = { id: 'sparky', name: 'Sparky', role: 'coordinator', runtime: 'echo', model: '', instructions: '' }
const task = (number, patch = {}) => ({ id: `t${number}`, code: `TASK-${number}`, projectId: 'p', name: `Task ${number}`, prompt: '', status: 'Review', priority: 'Medium', ownerNode: 'self', agentId: 'builder', result: 'Done.', createdAt: 0, updatedAt: NOW, ...patch })
const tasks = [
  task(1, { reviewNotice: 'The reviewer asks you to look: the checkout page on a phone' }),
  task(2, { reviewNotice: 'The reviewer asks you to look: the price list' }),
  task(3, { reviewNotice: 'The reviewer asks you to look: the cart' }),
  task(4, { status: 'Backlog', result: undefined, parents: ['t9'] }),
  task(5, { reviewNotice: 'Review was cancelled because the task or project changed.' }),
  task(6, { reviewNotice: 'Review was interrupted when PerkOS Runtime closed.' }),
  task(7, { reviewNotice: 'Waiting for you: checks: npm test' }),
  task(8, { reviewNotice: 'The pull request has conflicts with the default branch.' }),
  task(9, { reviewNotice: 'Stopped after 3 reviewer rounds.' }),
  task(10, { status: 'Backlog', result: undefined, parents: ['t9', 't11'] }),
  task(11, { status: 'In progress', result: undefined, dispatchState: 'working' }),
  task(12, { status: 'Done', pr: 'https://github.com/shop/site/pull/12', mergeRequest: { id: 'm', head: 'h', pr: 'https://github.com/shop/site/pull/12', summary: '', state: 'merged', reason: '', mergedAt: NOW - 1000 } }),
]
const messages = [
  { id: 'q1', kind: 'question', from: 'self', fromName: 'Studio', to: 'person', taskId: 't1', text: 'TASK-1 waits for your look', ts: NOW },
  { id: 'q4', kind: 'question', from: 'self', fromName: 'Studio', to: 'person', taskId: 't4', text: 'TASK-4 waits for TASK-9, which is stuck', action: { kind: 'drop-wait', label: 'Drop the wait', parentId: 't9' }, ts: NOW },
  { id: 'q5', kind: 'question', from: 'self', fromName: 'Studio', to: 'person', taskId: 't5', text: 'TASK-5 review was cancelled', action: { kind: 'review-again', label: 'Review again' }, ts: NOW },
]
const status = sparkyStatus({ project, tasks, messages, work: [], agentName: () => 'Builder', here: 'Studio', now: NOW })
const card = { id: 'status-1', role: 'assistant', content: 'Where it stands', at: NOW, source: 'PerkOS Runtime', botId: 'sparky', card: { kind: 'status', status } }

let root, container, api
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
  api = {
    projects: { sparky: { history: vi.fn().mockResolvedValue([card]), send: vi.fn().mockResolvedValue({ turnId: 'x' }), status: vi.fn().mockResolvedValue(), did: vi.fn().mockResolvedValue(), read: vi.fn().mockResolvedValue(), clear: vi.fn().mockResolvedValue(), stop: vi.fn().mockResolvedValue() } },
    coordination: { get: vi.fn().mockResolvedValue({ messages }), act: vi.fn().mockResolvedValue(), done: vi.fn().mockResolvedValue() },
    desks: { get: vi.fn().mockResolvedValue({ id: 'research' }) },
    tasks: { approve: vi.fn().mockResolvedValue({}), sendBack: vi.fn().mockResolvedValue(), reviewAgain: vi.fn().mockResolvedValue(), reviewAgainExact: vi.fn().mockResolvedValue(), requestReviewAgain: vi.fn().mockResolvedValue({ status: 'requested', at: 1 }), update: vi.fn().mockResolvedValue({}), start: vi.fn().mockResolvedValue() },
    openExternal: vi.fn().mockResolvedValue(),
    onEvent: () => () => undefined,
  }
  window.perkos = api
})
afterEach(() => {
  act(() => root?.unmount())
  vi.useRealTimers()
  document.body.replaceChildren()
  delete window.runtimeLifecycle
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount({ desktop = true, shown = project, store = new LiveStore() } = {}) {
  if (desktop) window.runtimeLifecycle = {}
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  function Panel({ boardTasks }) {
    const live = useLiveTurn('sparky-p')
    return <SparkyPanel project={shown} sparky={sparky} runtime={{ id: 'echo', label: 'Echo', defaultModel: 'm1' }} tasks={boardTasks} computers={2} live={live} notice={undefined} onNotice={vi.fn()} onRead={vi.fn()} />
  }
  const render = boardTasks => act(async () => root.render(<LiveStoreContext.Provider value={store}><Panel boardTasks={boardTasks} /></LiveStoreContext.Provider>))
  await render(tasks)
  return render
}
const buttons = (within = container) => [...within.querySelectorAll('button')]
const button = (label, within = container) => buttons(within).find(element => element.textContent === label)
const group = decision => container.querySelector(`.sparky-group[data-decision="${decision}"]`)
const item = code => [...container.querySelectorAll('.sparky-item')].find(element => element.querySelector('.sparky-code')?.textContent === code)
const click = async element => { await act(async () => element.click()) }
const dialog = () => container.querySelector('dialog[open]')
async function type(element, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('shows one update notice in Sparky’s chat and starts the update from its button', async () => {
  const computer = { version: '1.4.80', latestBuild: 82, keepLatest: true, updatingTo: 'abcdef0', updateWaitReason: 'sparky' }
  api.nodes = { updateNow: vi.fn().mockResolvedValue() }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const render = updateWaitReason => act(async () => root.render(
    <SparkyPanel project={project} sparky={sparky} tasks={tasks} computers={1} onNotice={() => {}} onRead={() => {}}
      updateNotice={<SparkyUpdate computer={{ ...computer, updateWaitReason }} />} />
  ))
  await render('sparky')
  const notices = container.querySelectorAll('.sparky-update')
  expect(notices).toHaveLength(1)
  expect(notices[0].querySelector('[role="status"]').textContent).toBe('Update waiting · 2 builds behind')
  await click(button('Update now', notices[0]))
  expect(api.nodes.updateNow).toHaveBeenCalledOnce()

  await render('installing')
  expect(container.querySelector('.sparky-update')).toBeNull()
})

it('shows the same model notice on Home and in project chat, with one action on the saved reply', async () => {
  const runtime = { id: sparky.runtime, label: 'Codex', state: 'needs-setup', local: false,
    models: ['gpt'], defaultModel: 'gpt', actions: [{ id: 'login' }], cli: { installed: true, signedIn: false } }
  const modelProblem = sparkyAvailability(sparky, [runtime])
  const openModels = vi.fn()
  const retry = vi.fn()
  const sparkyRecovery = { openModels, retry }
  const request = { id: 'request', at: NOW, role: 'user', content: 'Add a task' }
  const failure = { id: 'failure', at: NOW, role: 'assistant', replyTo: request.id,
    content: 'I received your message. I am signed out of Codex on this computer. I kept it so I can try again.',
    sparkyFailure: { ...modelProblem, runtime: runtime.id, model: '' } }
  const listeners = new Set()
  api.onEvent = callback => { listeners.add(callback); return () => listeners.delete(callback) }
  api.desks.list = async () => []
  api.knowledge = { scopes: async () => [] }
  api.projects.sparky.history.mockResolvedValue([request, failure, card])
  container = document.createElement('div')
  root = createRoot(container)
  document.body.append(container)
  await act(async () => root.render(<>
    <HomeView profile={{ name: 'Ana' }} sparky={sparky} bots={[sparky]} orgs={[]} runtimes={[runtime]}
      modelProblem={modelProblem} sparkyRecovery={sparkyRecovery} history={[]} onSend={() => {}} />
    <SparkyPanel project={project} sparky={sparky} runtime={runtime} tasks={tasks} computers={1}
      modelProblem={modelProblem} sparkyRecovery={sparkyRecovery} onRead={() => {}} onNotice={() => {}} />
  </>))
  expect(container.querySelector('.home-sparky textarea').placeholder).toBe('Ask Sparky Admin anything, about any project or none')
  expect([...container.querySelectorAll('.home-model')].map(element => element.textContent))
    .toEqual(Array(2).fill('I am signed out of Codex on this computer. Sign in under Settings, Models'))
  expect(container.querySelector('.msg.user small').textContent).toBe('Waiting for Sparky')
  const reply = [...container.querySelectorAll('.msg.assistant')].find(element => element.textContent.includes('I received your message.'))
  expect(buttons(reply).map(element => element.textContent)).toEqual(['Sign in under Settings, Models'])
  await click(button('Sign in under Settings, Models', reply))
  expect(openModels).toHaveBeenCalledOnce()

  const emit = async message => act(async () => {
    for (const listener of listeners) listener({ type: 'turn/done', chatId: 'sparky-p', turnId: message.id, botId: sparky.id, message })
  })
  await emit({ ...failure, id: 'alternate', sparkyFailure: { ...failure.sparkyFailure, alternative: { runtime: 'builtin', label: 'Qwen' } } })
  await click(button('Answer with Qwen this time'))
  expect(retry).toHaveBeenCalledExactlyOnceWith(request.id)
  await emit({ ...failure, id: 'timeout', content: 'I ran out of time while answering.',
    sparkyFailure: { ...failure.sparkyFailure, kind: 'timeout', action: 'retry', alternative: { runtime: 'builtin', label: 'Qwen' } } })
  expect(button('Answer with Qwen this time')).toBeUndefined()
  await click(button('Continue'))
  expect(retry).toHaveBeenNthCalledWith(2, request.id)
  await emit({ id: 'answer', role: 'assistant', content: 'Here is the proposed task.', at: NOW, replyTo: request.id })
  expect(container.querySelector('.sparky-waiting')).toBeNull()
  expect(button('Continue')).toBeUndefined()
})

const searchField = () => container.querySelector('input[aria-label="Search messages"]')
const matchCount = () => container.querySelector('.chat-search-count')?.textContent
const activeMatch = () => container.querySelector('[data-search-match="active"]')
const searchButton = label => container.querySelector(`.chat-search button[aria-label="${label}"]`)

async function mountSearch() {
  api.projects.sparky.history.mockResolvedValue([
    { role: 'user', content: 'Can we check the checkout?', at: NOW - 2 },
    { role: 'assistant', content: 'Checkout is ready in TASK-384.', at: NOW - 1 },
    { role: 'assistant', content: 'The price list is in TASK-3840.', at: NOW },
  ])
  await mount()
}

it('finds a word, highlights matches, and scrolls between them and back to the latest message', async () => {
  await mountSearch()
  const transcript = container.querySelector('.transcript')
  const [first, second] = transcript.querySelectorAll('.msg.user, .msg-row')
  Object.defineProperty(transcript, 'scrollHeight', { value: 800 })
  transcript.scrollTop = 800
  vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => ({ top: 100 - transcript.scrollTop, height: 40 }))
  vi.spyOn(second, 'getBoundingClientRect').mockImplementation(() => ({ top: 300 - transcript.scrollTop, height: 40 }))

  await type(searchField(), ' Checkout ')
  expect(matchCount()).toBe('1 of 2')
  expect(transcript.querySelectorAll('[data-search-match]')).toHaveLength(2)
  expect(activeMatch()).toBe(first)
  expect(transcript.scrollTop).toBe(100)
  await click(searchButton('Next match'))
  expect(matchCount()).toBe('2 of 2')
  expect(activeMatch()).toBe(second)
  expect(transcript.scrollTop).toBe(300)
  await click(searchButton('Previous match'))
  expect(activeMatch()).toBe(first)
  expect(transcript.scrollTop).toBe(100)

  await click(searchButton('Clear search'))
  expect(searchField().value).toBe('')
  expect(transcript.querySelector('[data-search-match]')).toBeNull()
  expect(transcript.scrollTop).toBe(800)
})

it('finds a complete task code regardless of case', async () => {
  await mountSearch()
  await type(searchField(), 'task-384')
  expect(matchCount()).toBe('1 of 1')
  expect(activeMatch().textContent).toContain('Checkout is ready in TASK-384.')
  expect(searchButton('Next match').disabled).toBe(true)
})

it('shows when no messages match and disables navigation', async () => {
  await mountSearch()
  await type(searchField(), 'receipts')
  expect(matchCount()).toBe('No matches')
  expect(activeMatch()).toBeNull()
  expect(searchButton('Next match').disabled).toBe(true)
  expect(searchButton('Previous match').disabled).toBe(true)
})

async function mountLongHistory() {
  api.projects.sparky.history.mockResolvedValue(Array.from({ length: 500 }, (_, index) => {
    const number = index + 1
    return {
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: number === 10 || number === 450 ? `Message ${number} about checkout` : `Message ${number}`,
      at: NOW + index,
    }
  }))
  await mount()
  return container.querySelector('.transcript')
}

it('shows the latest 200 messages and reveals earlier messages one page at a time', async () => {
  const transcript = await mountLongHistory()
  const rows = () => transcript.querySelectorAll('.msg.user, .msg-row')
  const earlier = () => button('Show earlier messages', transcript)
  expect(rows()).toHaveLength(200)
  expect(rows()[0].textContent).toContain('Message 301')
  expect(rows()[199].textContent).toContain('Message 500')
  expect(earlier()).toBeDefined()

  Object.defineProperty(transcript, 'scrollHeight', { get: () => rows().length * 20 })
  await click(earlier())
  expect(rows()).toHaveLength(400)
  expect(rows()[0].textContent).toContain('Message 101')
  expect(transcript.scrollTop).toBe(4000)

  await click(earlier())
  expect(rows()).toHaveLength(500)
  expect(earlier()).toBeUndefined()
})

it('renders and scrolls to an older search match, then returns to the latest page', async () => {
  const transcript = await mountLongHistory()
  const rows = () => transcript.querySelectorAll('.msg.user, .msg-row')
  expect(transcript.textContent).not.toContain('Message 10 about checkout')
  Object.defineProperties(transcript, { scrollHeight: { value: 4000 }, clientHeight: { value: 200 } })
  transcript.scrollTop = 3800
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return this.classList.contains('msg-row') && this.textContent.includes('Message 10 about checkout')
      ? { top: 900 - transcript.scrollTop, height: 40 }
      : { top: 0, height: 0 }
  })

  await type(searchField(), 'checkout')
  expect(matchCount()).toBe('1 of 2')
  expect(activeMatch().textContent).toContain('Message 10 about checkout')
  expect(rows()).toHaveLength(200)
  expect(transcript.scrollTop).toBe(820)

  await click(searchButton('Next match'))
  expect(matchCount()).toBe('2 of 2')
  expect(activeMatch().textContent).toContain('Message 450 about checkout')
  await click(searchButton('Clear search'))
  expect(activeMatch()).toBeNull()
  expect(rows()[0].textContent).toContain('Message 301')
  expect(rows()).toHaveLength(200)
  expect(transcript.scrollTop).toBe(4000)
})

it('keeps Shift+Enter for newlines and sends a multiline draft with Enter', async () => {
  await mount()
  const field = container.querySelector('.project-composer textarea')
  const pressEnter = async (shiftKey) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true })
    await act(async () => { field.dispatchEvent(event) })
    return event.defaultPrevented
  }
  await type(field, 'First line')
  expect(await pressEnter(true)).toBe(false)
  expect(api.projects.sparky.send).not.toHaveBeenCalled()
  await type(field, 'First line\nSecond line')
  expect(await pressEnter(false)).toBe(true)
  expect(api.projects.sparky.send).toHaveBeenCalledWith(project.id, 'First line\nSecond line')
  expect(field.value).toBe('')
})

it('renders the local main-thread warning once in the status card', async () => {
  const mainThreadWarning = 'This computer · task.read kept the main thread busy for five minutes (19668 calls/min, 14.2 seconds/min).'
  api.projects.sparky.history.mockResolvedValue([{ ...card, card: { kind: 'status', status: { ...status, mainThreadWarning } } }])
  await mount()
  const rendered = container.querySelector('.sparky-status')
  expect(rendered.textContent.split(mainThreadWarning)).toHaveLength(2)
})

it('renders all workload charts and refreshes the dashboard in place', async () => {
  const charts = [
    { kind: 'bar', title: 'Load per core', labels: ['Studio'], series: [{ label: '1 minute', values: [125] }] },
    { kind: 'bar', title: 'CPU busy', labels: ['Studio'], series: [{ label: 'CPU busy', values: [null] }] },
    { kind: 'stacked bar', title: 'Tasks by column', labels: ['Studio'], series: [{ label: 'Backlog', values: [3] }, { label: 'Review', values: [1] }] },
    { kind: 'table', title: 'Agents and their current tasks', series: [{ label: 'Builder', values: ['Studio', 'Builder', 'building', 'TASK-1', 'Checkout', 'In progress'] }] },
    { kind: 'pie', title: 'Open tasks by computer', slices: [{ label: 'Studio', value: 4, percent: 100 }] },
    { kind: 'pie', title: 'Agent status across computers', slices: [{ label: 'Busy', value: 1, percent: 100 }, { label: 'Idle', value: 0, percent: 0 }] },
  ]
  const summary = 'Here is the current load and work across your computers.'
  api.projects.sparky.history.mockResolvedValue([{ ...card, content: summary, card: { kind: 'workload', charts } }])
  api.projects.sparky.workload = vi.fn()
    .mockResolvedValueOnce(charts.map(chart => chart.title !== 'CPU busy' ? chart : {
      ...chart, series: [{ label: 'CPU busy', values: [42] }],
    }))
    .mockRejectedValueOnce(new Error('unavailable'))
  await mount()

  const dashboard = container.querySelector('.sparky-workload')
  expect(dashboard.previousElementSibling.textContent).toBe(summary)
  expect([...dashboard.querySelectorAll('h3')].map(title => title.textContent)).toEqual(charts.map(chart => chart.title))
  expect(dashboard.querySelector('table').textContent).toContain('TASK-1 Checkout')
  expect(dashboard.querySelectorAll('.workload-disc')).toHaveLength(2)
  expect(dashboard.textContent).toContain('125%')
  expect(dashboard.textContent).toContain('4 (100%)')
  expect(dashboard.textContent).toContain('Unavailable')

  await click(button('Refresh', dashboard))
  expect(api.projects.sparky.workload).toHaveBeenCalledExactlyOnceWith('p')
  expect(dashboard.textContent).toContain('42%')
  expect(dashboard.textContent).not.toContain('Unavailable')
  await click(button('Refresh', dashboard))
  expect(dashboard.textContent).toContain('Could not refresh workload.')
  expect(dashboard.textContent).toContain('42%')
})

it('shows Sparky’s own head with a glow inside the board panel rings', async () => {
  await mount()
  const orb = container.querySelector('.sparky-presence .sparky-orb[data-phase="listening"]')
  expect(orb.querySelector('img').getAttribute('src')).toBe(sparkyHead)
  expect(orb.querySelector('.sparky-orb-halo')).not.toBeNull()
  expect(orb.querySelectorAll('.sparky-orb-rings circle')).toHaveLength(2)
  expect(orb.querySelector('span.sparky-orb-marks-layer svg .sparky-orb-marks')).not.toBeNull()
  expect(orb.querySelector('.sparky-orb-marks-layer .sparky-orb-track')).toBeNull()
})

it('keeps the transcript and status cards out of the typing path on a 230-task board', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const boardTasks = [...tasks, ...Array.from({ length: 230 - tasks.length }, (_, i) => task(i + 13, { status: 'Backlog' }))]
  const history = Array.from({ length: 60 }, (_, i) => ({ ...card, id: `reply-${i}`, at: NOW + i, card: i % 10 === 0 ? card.card : undefined }))
  api.projects.sparky.history.mockResolvedValue(history)
  const drawCard = vi.spyOn(cards, 'sparkyCard')
  const formatTime = vi.spyOn(timestamps, 'messageTime')
  const panel = { project, sparky, tasks: boardTasks, computers: 2, onNotice: vi.fn(), onRead: vi.fn() }
  const render = live => root.render(
    <ProjectBoard project={project} tasks={boardTasks} agents={[sparky]} crews={[]} work={[]} onEdit={() => {}} desk={{ sparky: <SparkyPanel {...panel} live={live} /> }} />,
  )
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => render(undefined))
  const open = container.querySelector('.desk-rail-sparky')
  if (open !== null) await click(open)
  const input = container.querySelector('.sparky-conversation textarea')
  expect(container.querySelector('.board-columns')).toBeTruthy()
  expect(container.querySelectorAll('.sparky-conversation .msg')).toHaveLength(history.length)
  expect(drawCard).toHaveBeenCalled()
  drawCard.mockClear()
  formatTime.mockClear()

  const draft = 'Please summarize what needs my attention across this project.\n'.repeat(100)
  const start = performance.now()
  await type(input, draft)
  for (const key of 'Check the latest reviews.') await type(input, input.value + key)
  const elapsed = performance.now() - start
  console.info(`Sparky typing on 230 tasks: ${input.value.length} characters, 26 edits in ${elapsed.toFixed(1)} ms, ${formatTime.mock.calls.length} timestamp formats, ${drawCard.mock.calls.length} card draws`)
  expect(input.value).toBe(draft + 'Check the latest reviews.')
  expect(container.querySelector('.sparky-chip[data-phase]').textContent).toBe('Listening')
  expect(formatTime).not.toHaveBeenCalled()
  expect(drawCard).not.toHaveBeenCalled()
  expect(api.projects.sparky.send).not.toHaveBeenCalled()

  await act(async () => render({ turnId: 'live', source: 'Echo', text: 'Reviewing the board.' }))
  expect(container.querySelector('.sparky-chip[data-phase]').textContent).toBe('Speaking')
  expect(container.querySelector('.sparky-orb[data-phase="speaking"][data-job="open"] span.sparky-orb-job-layer svg .sparky-orb-job')).not.toBeNull()
  expect(drawCard).not.toHaveBeenCalled()
  expect(input.value).toBe(draft + 'Check the latest reviews.')
  await act(async () => render(undefined))
  await click(container.querySelector('button[aria-label="Send"]'))
  expect(api.projects.sparky.send).toHaveBeenCalledWith(project.id, draft + 'Check the latest reviews.')
  expect(input.value).toBe('')
})

it('draws where the project stands as cards with their buttons, and the presence above them', async () => {
  await mount({ desktop: false })
  const report = container.querySelector('.sparky-status').textContent
  const sections = ['Done 1', 'Needs you:', 'TASK-11 Task 11', 'Merged in the last 24 hours: 1']
  expect(sections.map(section => report.indexOf(section))).toEqual(sections.map(section => report.indexOf(section)).sort((a, b) => a - b))
  expect(sections.every(section => report.includes(section))).toBe(true)
  expect([...container.querySelectorAll('.sparky-group h3')].map(heading => heading.firstChild.textContent.trim())).toEqual(['Look and approve', 'Conflicts with main', 'Stopped after review rounds', 'Checks failed', 'Review cancelled', 'Waiting on another task'])
  // TASK-4's open drop-wait question belongs to the wait on TASK-9. TASK-9 needs the person's review.
  expect(container.querySelector('.sparky-presence-line').textContent).toBe('Watching 2 computers · 1 task running · 5 need you')
  expect(container.querySelector('.sparky-chip-model').textContent).toBe('Echo · m1')
  expect(container.querySelector('.sparky-chip[data-phase]').textContent).toBe('Listening')
  // Away from the computer's own window there is no Approve, only what that device may do.
  expect(buttons().some(element => element.textContent.startsWith('Approve'))).toBe(false)
  expect(button('Send back', item('TASK-1'))).toBeDefined()
  // A merged pull request opens on GitHub.
  await click(button('PR #12'))
  expect(api.openExternal).toHaveBeenCalledWith('https://github.com/shop/site/pull/12')
  expect(api.projects.sparky.status).not.toHaveBeenCalled()
  await click(button('Status'))
  expect(api.projects.sparky.status).toHaveBeenCalledWith('p')
})

it('shows the named builder wait in the running section of the status card', async () => {
  const queued = task(13, { status: 'In progress', result: undefined, dispatchState: 'queued' })
  const activity = 'Waiting for the agent to finish Task 11 (running for 4 min)'
  const queuedStatus = sparkyStatus({
    project, tasks: [...tasks, queued], messages, work: [{ taskId: queued.id, state: 'queued', activity }],
    agentName: () => 'Builder', here: 'Studio', now: NOW,
  })
  api.projects.sparky.history.mockResolvedValue([{ ...card, card: { kind: 'status', status: queuedStatus } }])
  await mount({ desktop: false })
  expect(container.querySelector('.sparky-builder-wait-line')?.textContent).toBe(activity)
})

it('approves with the window\'s own call, one task after another, only after the person confirms', async () => {
  await mount()
  await click(button('Approve 3', group('look')))
  // Nothing happens before the confirm, which lists every task with a box to leave one out.
  expect(api.tasks.approve).not.toHaveBeenCalled()
  const boxes = [...dialog().querySelectorAll('input[type="checkbox"]')]
  expect(boxes.map(box => box.closest('label').querySelector('b').textContent)).toEqual(['TASK-1 Task 1', 'TASK-2 Task 2', 'TASK-3 Task 3'])
  await click(boxes[1])
  await click(button('Approve 2', dialog()))
  expect(api.tasks.approve.mock.calls).toEqual([['t1'], ['t3']])
  // Sparky's question about TASK-1 is answered by the approval.
  expect(api.coordination.done).toHaveBeenCalledWith('p', 'q1')
  expect(api.projects.sparky.did).toHaveBeenCalledWith('p', 'approve', ['t1', 't3'], [], undefined)
  expect(dialog()).toBeNull()

  // Cancel does nothing at all.
  await click(button('Approve', item('TASK-2')))
  await click(button('Cancel', dialog()))
  expect(api.tasks.approve).toHaveBeenCalledTimes(2)
})

it('sends back only with a note, and says what could not be done', async () => {
  await mount()
  await click(button('Send back', item('TASK-1')))
  const confirm = button('Send back 1', dialog())
  expect(confirm.disabled).toBe(true)
  await type(dialog().querySelector('textarea'), 'Check it on a small phone')
  await click(button('Send back 1', dialog()))
  expect(api.tasks.sendBack).toHaveBeenCalledWith('t1', 'Check it on a small phone')
  expect(api.projects.sparky.did).toHaveBeenLastCalledWith('p', 'send-back', ['t1'], [], 'Check it on a small phone')

  // For failed checks the note the builder needs is already written.
  await click(button('Send back', item('TASK-7')))
  expect(dialog().querySelector('textarea').value).toMatch(/^These checks failed before the merge\. Fix them without changing behavior\. Failed: npm test\./)
  await click(button('Cancel', dialog()))

  api.tasks.approve.mockImplementation(async id => { if (id === 't3') throw new Error('It is being merged.') })
  await click(button('Approve 3', group('look')))
  await click(button('Approve 3', dialog()))
  expect(api.projects.sparky.did).toHaveBeenLastCalledWith('p', 'approve', ['t1', 't2'], [{ taskId: 't3', reason: 'It is being merged.' }], undefined)
})

it('reviews again and drops a wait through Sparky\'s own actions when he asked, and the board\'s calls otherwise', async () => {
  vi.stubGlobal('crypto', webcrypto)
  await mount()
  await click(button('Review again 2', group('cancelled')))
  const revision = await reviewAgainRevision(tasks.find(task => task.id === 't6'))
  await act(async () => {
    button('Review again 2', dialog()).click()
    await vi.waitFor(() => expect(api.tasks.requestReviewAgain.mock.calls).toEqual([['t6', revision]]))
  })
  expect(api.coordination.act).toHaveBeenCalledWith('p', 'q5')
  expect(api.tasks.reviewAgainExact).not.toHaveBeenCalled()
  expect(api.tasks.reviewAgain).not.toHaveBeenCalled()
  expect(api.projects.sparky.did).toHaveBeenLastCalledWith('p', 'review-again', ['t5', 't6'], [], undefined)

  await click(button('Drop the wait', item('TASK-4')))
  await click(button('Drop the wait 1', dialog()))
  expect(api.coordination.act).toHaveBeenLastCalledWith('p', 'q4')
  expect(api.tasks.update).not.toHaveBeenCalled()
  await click(button('Drop the wait', item('TASK-10')))
  await click(button('Drop the wait 1', dialog()))
  expect(api.tasks.update).toHaveBeenCalledWith('t10', { parents: ['t11'] })
})

it('points to the saved review request when Sparky loses the owner response', async () => {
  vi.stubGlobal('crypto', webcrypto)
  api.tasks.requestReviewAgain.mockRejectedValueOnce(new Error('Link lost its reply.'))
  api.tasks.pendingReviewAgain = vi.fn().mockResolvedValue({ requestId: 'saved' })
  await mount()
  await click(button('Review again 2', group('cancelled')))
  const revision = await reviewAgainRevision(tasks.find(task => task.id === 't6'))
  await act(async () => {
    button('Review again 2', dialog()).click()
    await vi.waitFor(() => expect(api.projects.sparky.did).toHaveBeenCalled())
  })
  expect(api.tasks.requestReviewAgain.mock.calls).toEqual([['t6', revision]])
  expect(api.tasks.reviewAgainExact).not.toHaveBeenCalled()
  expect(api.projects.sparky.did).toHaveBeenLastCalledWith('p', 'review-again', ['t5'],
    [{ taskId: 't6', reason: 'Link lost its reply. Open the task to check the earlier review request.' }], undefined)
})

it('keeps the exact desktop fallback in Sparky when saved requests are unavailable', async () => {
  vi.stubGlobal('crypto', webcrypto)
  delete api.tasks.requestReviewAgain
  await mount()
  await click(button('Review again 2', group('cancelled')))
  const revision = await reviewAgainRevision(tasks.find(task => task.id === 't6'))
  await act(async () => {
    button('Review again 2', dialog()).click()
    await vi.waitFor(() => expect(api.projects.sparky.did).toHaveBeenCalled())
  })
  expect(api.tasks.reviewAgainExact.mock.calls).toEqual([['t6', revision]])
  expect(api.tasks.reviewAgain).not.toHaveBeenCalled()
})

it('shows only the groups of the project\'s desk, and its greeting', async () => {
  api.desks.get.mockResolvedValue({ id: 'research', version: 1, sparky: { greeting: 'I keep track of the research for you.', groups: ['look', 'decide', 'waiting', 'running'] } })
  await mount({ shown: { ...project, desk: { id: 'research', version: 1, name: 'Research' } } })
  expect(api.desks.get).toHaveBeenCalledWith('research', 1)
  expect([...container.querySelectorAll('.sparky-group')].map(each => each.dataset.decision)).toEqual(['look', 'decide', 'waiting'])
  // What needs the person in a group the desk leaves out still shows, under Decide.
  expect([...group('decide').querySelectorAll('.sparky-code')].map(code => code.textContent)).toEqual(['TASK-5', 'TASK-6', 'TASK-7', 'TASK-8', 'TASK-9'])

  api.projects.sparky.history.mockResolvedValue([])
  act(() => root.unmount())
  await mount({ shown: { ...project, desk: { id: 'research', version: 1, name: 'Research' } } })
  expect(container.querySelector('.sparky-empty').textContent).toBe('I keep track of the research for you.')
})


it.each([
  [true, 'perkos', undefined],
  [false, 'perkos', 'Use project themes is off.'],
  [true, 'high-contrast', 'Your High contrast choice overrides the project theme.'],
])('shows theme swatches with project themes %s and preference %s', async (enabled, preference, warning) => {
  vi.stubGlobal('perkosTheme', {
    themes: { 'ember-night': { label: 'Ember' } },
    getPreference: () => preference,
    getUseProjectThemes: () => enabled,
    getRevision: () => 0,
    getCustomTheme: () => undefined,
    cssTokens: theme => theme.tokens,
  })
  api.projects.sparky.history.mockResolvedValue([{
    id: 'theme-proposal', role: 'assistant', at: NOW, content: 'Change the project theme.',
    card: { kind: 'proposal', available: true, intro: '', rows: [{
      label: 'Change the project theme', setting: true, details: ['Current: Ember', 'Proposed: Violet'],
      theme: { current: 'ember-night', proposed: { name: 'Violet', scheme: 'dark', version: 1, tokens: { '--text': '#FAF4FF' } } },
    }] },
  }])
  await mount()
  const proposal = container.querySelector('[aria-label="Proposed actions"]')
  const [before, after] = proposal.querySelectorAll('.sparky-theme-side')
  expect(before.textContent).toBe('BeforeEmber')
  expect(after.textContent).toBe('AfterViolet')
  expect(before.querySelector('[data-theme="ember-night"]').children).toHaveLength(5)
  const custom = after.querySelector('[data-theme-scheme="dark"]')
  expect(custom.children).toHaveLength(5)
  expect(custom.style.getPropertyValue('--text')).toBe('#FAF4FF')
  if (warning !== undefined) expect(proposal.textContent).toContain(warning)
  else expect(proposal.querySelector('p')).toBeNull()
  expect(button('Do it', proposal).disabled).toBe(false)
})

it('lists stopped-task investigations with their age in notifications and dismisses one or all', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  window.runtimeLifecycle = {}
  const proposal = (id, label) => ({
    id, role: 'assistant', at: NOW - 180_000, content: label,
    card: { kind: 'proposal', available: true, intro: '', rows: [{ label, details: [] }] },
  })
  const proposals = [1, 2, 3].map(number => proposal('task-stop-' + number, 'Investigate what stopped TASK-' + number))
  const requested = proposal('regular-proposal', 'Create a task')
  let history = [...proposals, requested]
  api.projects.sparky.history.mockImplementation(async () => history)
  api.projects.sparky.decideProposal = vi.fn(async (_project, id) => {
    history = history.map(message => message.id === id ? { ...message, card: { ...message.card, available: false } } : message)
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const panel = <SparkyPanel project={project} sparky={sparky} tasks={tasks} computers={1} onNotice={() => {}} onRead={() => {}} />
  await act(async () => root.render(<ProjectBoard project={project} tasks={tasks} agents={[sparky]} crews={[]} work={[]} onEdit={() => {}} desk={{ sparky: panel }} />))
  const open = container.querySelector('.desk-rail-sparky')
  if (open !== null) await click(open)
  const pinned = container.querySelector('.project-composer [aria-label="Pinned proposal"]')
  expect(pinned.textContent).toContain('Create a task')
  expect(pinned.querySelector('time').textContent).toBe('3 min ago')
  expect(container.querySelector('.sparky-conversation').textContent).not.toContain('Investigate what stopped')
  await click(container.querySelector('.project-notifications-button'))
  const notices = container.querySelector('[aria-label="Sparky proposals"]')
  expect(notices.textContent).toContain('Investigate what stopped TASK-3')
  expect(notices.querySelector('time').textContent).toBe('3 min ago')
  await click(button('Dismiss', notices))
  expect(notices.textContent).not.toContain('Investigate what stopped TASK-3')
  expect(notices.textContent).toContain('Investigate what stopped TASK-2')
  expect(container.querySelector('.sparky-pinned-proposal')).toBe(pinned)
  await click(button('Cancel', pinned))
  expect(container.querySelector('.sparky-pinned-proposal')).toBeNull()
  await click(container.querySelector('.project-notifications-button'))
  await click(button('Dismiss all proposals', container.querySelector('[aria-label="Sparky proposals"]')))
  expect(container.querySelector('[aria-label="Sparky proposals"]')).toBeNull()
  expect(api.projects.sparky.decideProposal.mock.calls).toEqual(
    ['task-stop-3', requested.id, 'task-stop-2', 'task-stop-1'].map(id => ['p', id, false, 'button']),
  )
})

it('keeps an open Sparky chat with saved proposals idle until a new reply arrives', async () => {
  vi.useFakeTimers({ now: NOW })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  window.runtimeLifecycle = {}
  const listeners = new Set()
  api.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  const history = Array.from({ length: 120 }, (_, i) => ({
    id: `proposal-${i}`, role: 'assistant', at: NOW - (120 - i) * 60_000, content: `Review task ${i}.`,
    card: { kind: 'proposal', available: i === 119, intro: '', rows: [{ label: `Review task ${i}`, details: [] }] },
  }))
  api.projects.sparky.history.mockResolvedValue(history)
  const formatAge = vi.spyOn(recap, 'agoText')
  const commit = vi.fn()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(
    <Profiler id="Sparky PM" onRender={commit}>
      <SparkyPanel project={project} sparky={sparky} tasks={[]} computers={1} onNotice={() => {}} onRead={() => {}} />
    </Profiler>,
  ))
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  const transcript = container.querySelector('.transcript')
  expect(transcript.querySelectorAll('.msg-row')).toHaveLength(history.length)
  expect(container.querySelectorAll('.sparky-proposal-row')).toHaveLength(history.length + 1)
  expect(container.querySelector('[aria-label="Pinned proposal"]')).not.toBeNull()
  expect(commit).toHaveBeenCalled()
  commit.mockClear()
  formatAge.mockClear()
  api.projects.sparky.history.mockClear()

  for (let tick = 0; tick < 12; tick++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  }
  expect(formatAge.mock.calls.length).toBe(0)
  expect(commit).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  expect(api.projects.sparky.history).not.toHaveBeenCalled()
  expect(transcript.querySelectorAll('.msg-row')).toHaveLength(history.length)
  expect(container.querySelectorAll('.sparky-proposal-row')).toHaveLength(history.length + 1)

  const reply = { id: 'reply', role: 'assistant', at: Date.now(), content: 'The release checks passed.' }
  await act(async () => {
    for (const listener of listeners) listener({ type: 'turn/done', chatId: 'sparky-p', turnId: reply.id, botId: sparky.id, message: reply })
  })
  expect(transcript.querySelectorAll('.msg-row')).toHaveLength(history.length + 1)
  expect(transcript.lastElementChild.textContent).toContain(reply.content)
})

it.each(['Do it', 'Cancel', 'stale'])('keeps a proposal just above the composer after news arrives, until %s', async outcome => {
  const proposal = {
    id: 'open-proposal', role: 'assistant', at: NOW, content: 'Review the release checks.',
    card: { kind: 'proposal', available: true, intro: '', rows: [{ label: 'Review the release checks', details: [] }] },
  }
  const listeners = new Set()
  api.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  const emit = message => act(async () => {
    listeners.forEach(listener => listener({ type: 'turn/done', chatId: 'sparky-p', turnId: message.id, message }))
  })
  api.projects.sparky.history.mockResolvedValue([proposal])
  api.projects.sparky.decideProposal = vi.fn().mockResolvedValue()
  await mount()
  const composer = container.querySelector('.project-composer')
  const pinned = composer.querySelector('[aria-label="Pinned proposal"]')
  expect(pinned.nextElementSibling).toBe(composer.querySelector('.composer-box'))
  for (let i = 1; i <= 4; i++) {
    const line = 'Update ' + i
    await emit({
      id: 'news-' + i, role: 'assistant', at: NOW + i, content: line,
      card: { kind: 'news', items: [{ what: 'sparky', name: 'Sparky', line }] },
    })
  }
  const transcript = container.querySelector('.transcript')
  const original = transcript.querySelector('[aria-label="Proposed actions"]')
  expect(original.textContent).toContain('Review the release checks')
  expect(transcript.textContent).toContain('Update 4')
  expect(composer.querySelector('[aria-label="Pinned proposal"]')).toBe(pinned)
  expect(button('Do it', pinned).disabled).toBe(false)
  expect(button('Cancel', pinned).disabled).toBe(false)

  if (outcome === 'stale') {
    await emit({ id: 'new-answer', role: 'assistant', at: NOW + 5, content: 'Here is the updated plan.' })
    expect(api.projects.sparky.decideProposal).not.toHaveBeenCalled()
  } else {
    await click(button(outcome, pinned))
    expect(api.projects.sparky.decideProposal).toHaveBeenCalledExactlyOnceWith('p', proposal.id, outcome === 'Do it', 'button')
  }
  expect(composer.querySelector('[aria-label="Pinned proposal"]')).toBeNull()
  expect(transcript.contains(original)).toBe(true)
  expect(button('Do it', original)).toBeUndefined()
})

it('unpins a requested proposal when a board update makes it stale', async () => {
  const proposal = {
    id: 'requested-review', role: 'assistant', at: NOW, content: 'Compare related diffs',
    card: { kind: 'proposal', available: true, intro: '', rows: [{ label: 'Compare related diffs', details: [] }] },
  }
  api.projects.sparky.history.mockResolvedValue([proposal])
  const render = await mount()
  expect(container.querySelector('.sparky-pinned-proposal')).toBeTruthy()
  api.projects.sparky.history.mockResolvedValue([{ ...proposal, card: { ...proposal.card, available: false } }])
  await render(tasks.filter(each => each.id !== 't9'))
  expect(container.querySelector('.sparky-pinned-proposal')).toBeNull()
  expect(container.querySelector('.transcript [aria-label="Proposed actions"]').textContent).toContain('Compare related diffs')
})

it('ends Answering when the proposal arrives and only runs it after Do it', async () => {
  const proposal = {
    id: 'proposal-1', role: 'assistant', at: NOW, content: 'Create 7 tasks on the Mac Studio. Close Cycle 2. Change auto run.',
    card: { kind: 'proposal', available: true, intro: 'Here is the plan.', rows: [
      { label: 'Create 7 tasks on the Mac Studio', details: ['Create Menu\nWhat to do: Show prices'] },
      { label: 'Close Cycle 2', details: [] },
      { label: 'Change auto run', details: ['Current: Off', 'Proposed: On'], setting: true },
    ] },
  }
  const listeners = new Set()
  api.onEvent = callback => { listeners.add(callback); return () => listeners.delete(callback) }
  let store = new LiveStore()
  const emit = event => act(async () => {
    const full = { chatId: 'sparky-p', botId: 'sparky', turnId: proposal.id, ...event }
    store.handle(full)
    listeners.forEach(listener => listener(full))
  })
  let finishDecision
  let loadHistory
  api.projects.sparky.history.mockImplementationOnce(() => new Promise(resolve => { loadHistory = resolve }))
  api.projects.sparky.decideProposal = vi.fn(() => new Promise(resolve => { finishDecision = resolve }))
  await mount({ store })
  await emit({ type: 'turn/start', source: 'Echo' })
  await emit({ type: 'turn/text', delta: 'Here is the plan.' })
  await emit({ type: 'turn/done', message: { ...card, id: 'status-during-turn' } })
  expect(container.querySelector('.sparky-panel').dataset.phase).toBe('speaking')
  expect(container.querySelector('.sparky-activity').textContent).toBe('Answering…')
  await emit({ type: 'turn/done', message: proposal })
  await act(async () => loadHistory([card]))
  const proposed = container.querySelector('section[aria-label="Proposed actions"]')
  expect(proposed.textContent).toContain('Create 7 tasks on the Mac Studio')
  expect(proposed.textContent).toContain('Close Cycle 2')
  expect(proposed.textContent).toContain('Show prices')
  const setting = [...proposed.querySelectorAll('li')].find(row => row.textContent.includes('Change auto run'))
  expect(setting.querySelector('details').open).toBe(true)
  expect(setting.textContent).toContain('Current: Off')
  expect(setting.textContent).toContain('Proposed: On')
  expect(container.querySelector('.sparky-panel').dataset.phase).toBe('listening')
  expect(api.projects.sparky.decideProposal).not.toHaveBeenCalled()
  expect(button('Cancel', proposed).disabled).toBe(false)
  expect(button('Do it', proposed).disabled).toBe(false)

  await emit({ type: 'turn/start', turnId: 'later', source: 'Echo' })
  expect(button('Do it', proposed).disabled).toBe(true)
  expect(proposed.textContent).toContain('Wait for Sparky to finish answering.')
  await emit({ type: 'turn/error', turnId: 'later', error: 'Stopped.' })
  expect(button('Do it', proposed).disabled).toBe(false)

  act(() => root.unmount())
  api.projects.sparky.history.mockResolvedValue([proposal])
  store = new LiveStore()
  await mount({ store })
  expect(button('Do it').disabled).toBe(false)
  await click(button('Do it'))
  expect(button('Do it').disabled).toBe(true)
  expect(container.querySelector('.sparky-proposal-blocked').textContent).toBe('Carrying out your request…')
  expect(api.projects.sparky.decideProposal).toHaveBeenCalledExactlyOnceWith('p', 'proposal-1', true, 'button')
  expect(api.tasks.update).not.toHaveBeenCalled()
  await emit({ type: 'turn/done', turnId: 'result-proposal-1', message: { id: 'result-proposal-1', role: 'assistant', at: NOW + 1, content: 'Done: Close Cycle 2.' } })
  await act(async () => finishDecision())
  expect(container.querySelector('.sparky-panel').dataset.phase).toBe('listening')
  expect(button('Do it')).toBeUndefined()
  expect(container.textContent).toContain('Done: Close Cycle 2.')
})

it('replaces the project merge-stall message on a reminder and removes it on settlement', async () => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const text = '2 approved tasks have been waiting for the merge turn.'
  const render = mergeStall => act(async () => root.render(<SparkyPanel project={project} sparky={sparky}
    tasks={[]} computers={2} mergeStall={mergeStall} onNotice={() => {}} onRead={() => {}} />))
  const alerts = () => [...container.querySelectorAll('.msg.assistant')].filter(message => message.textContent.includes(text))

  await render({ text, since: NOW, at: NOW + 31 * 60_000 })
  expect(alerts()).toHaveLength(1)
  await render({ text, since: NOW, at: NOW + 91 * 60_000 })
  expect(alerts()).toHaveLength(1)
  await render(undefined)
  expect(alerts()).toHaveLength(0)
})
