// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sparkyHead from '../src/renderer/src/avatars/sparky-head.webp'
import { SparkyPanel } from '../src/renderer/src/work/SparkyPanel'
import { LiveStore, LiveStoreContext, useLiveTurn } from '../src/renderer/src/chat/live-store'
import { AppShell } from '../src/renderer/src/AppShell'
import { joinProjectOverviews } from '../src/shared/projects-across-nodes'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import * as cards from '../src/renderer/src/work/SparkyCards'
import * as timestamps from '../src/renderer/src/chat/message-time'
import { needsYou } from '../src/shared/needs-you'
import { sparkyStatus, statusLines } from '../src/shared/sparky-status'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const NOW = 1_800_000_000_000
const project = { id: 'p', orgId: 'o', name: 'Coffee shop', goal: '', review: 'reviewer', selfRepair: false, createdAt: 0, updatedAt: 0 }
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
  { id: 'q10', kind: 'question', from: 'self', fromName: 'Studio', to: 'person', taskId: 't10', text: 'Check whether TASK-10 still needs this dependency', ts: NOW },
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
    tasks: { approve: vi.fn().mockResolvedValue({}), sendBack: vi.fn().mockResolvedValue(), reviewAgain: vi.fn().mockResolvedValue(), update: vi.fn().mockResolvedValue({}), start: vi.fn().mockResolvedValue() },
    openExternal: vi.fn().mockResolvedValue(),
    onEvent: () => () => undefined,
  }
  window.perkos = api
})
afterEach(() => {
  act(() => root?.unmount())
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
  function Panel() {
    const live = useLiveTurn('sparky-p')
    return <SparkyPanel project={shown} sparky={sparky} runtime={{ id: 'echo', label: 'Echo', defaultModel: 'm1' }} tasks={tasks} computers={2} live={live} notice={undefined} onNotice={vi.fn()} onRead={vi.fn()} />
  }
  await act(async () => root.render(<LiveStoreContext.Provider value={store}><Panel /></LiveStoreContext.Provider>))
}
const buttons = (within = container) => [...within.querySelectorAll('button')]
const button = (label, within = container) => buttons(within).find(element => element.textContent === label)
const group = decision => container.querySelector(`.sparky-group[data-decision="${decision}"]`)
const item = code => [...container.querySelectorAll('.sparky-item')].find(element => element.querySelector('.sparky-code')?.textContent === code)
const click = async element => { await act(async () => element.click()) }
const dialog = () => container.querySelector('dialog[open]')
async function type(element, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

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
})

it.each(['question', 'failed merge checks'])('agrees on the current wait for %s across the strip, Sparky status, and Projects badge', async kind => {
  const shown = kind === 'question' ? project : { ...project, mergeAfterApproval: true, merger: { nodeId: 'self', name: 'Studio', agentId: 'builder' } }
  const pending = kind === 'question' ? task(25) : task(25, {
    dispatchState: 'awaiting_merge', reviewNotice: 'Person decided.', approvalBy: 'person', approvedHead: 'h',
    mergeRequest: { id: 'm25', head: 'h', pr: 'https://github.com/shop/site/pull/25', summary: '', state: 'blocked', reason: 'checks: npm test' },
  })
  const settledTasks = [
    task(21, { status: 'Backlog' }),
    task(22, { status: 'Done', dispatchState: 'failed' }),
    task(23, { reviewNotice: 'Merged by Sparky.' }),
    task(24, { dispatchState: 'awaiting_merge', reviewNotice: 'Person decided.', pr: 'https://github.com/shop/site/pull/24' }),
  ]
  const settledMessages = settledTasks.map((task, index) => ({
    ...messages[0], id: `old-${index}`, taskId: task.id, ok: index === 0,
    ...(index === 0 ? { answer: 'Sparky handled it.', ts: Date.now() } : {}),
  }))
  const notices = kind === 'failed merge checks' ? settledMessages : [...settledMessages,
    { ...messages[0], id: 'first', taskId: 't25' },
    { ...messages[0], id: 'second', taskId: 't25', text: 'Choose a label' },
  ]
  api.coordination.get.mockResolvedValue({ messages: notices })
  const render = (boardTasks, expected) => {
    const input = { project: shown, tasks: boardTasks, messages: notices,
      work: [], agentName: () => 'Builder', here: 'Studio', now: NOW }
    const status = sparkyStatus(input)
    expect(status.summary.needsYou).toEqual(expected)
    expect(statusLines(status).needs).toBe(expected.length ? 'Needs you: TASK-25' : 'Nothing needs you now')
    const decisions = status.groups.filter(group => group.decision !== 'running').flatMap(group => group.items)
    expect(decisions.map(item => item.code)).toEqual(expected)
    if (kind === 'failed merge checks' && expected.length) expect(decisions[0].reason).toContain('checks: npm test')
    const overview = { projectId: 'p', orgId: 'o', name: project.name, needsYou: needsYou(shown, boardTasks, notices).length,
      waiting: 13, working: 0, threads: [], updatedAt: NOW }
    const [joined] = joinProjectOverviews({ local: [overview], localName: 'Studio',
      remote: [{ nodeId: 'mini', nodeName: 'Mini', offline: false, overviews: [overview] }] })
    root.render(<AppShell tab="projects" projectsWaiting={joined.needsYou} onNavigate={vi.fn()}
      railExpanded={false} onRailExpanded={vi.fn()} agentCount={1} nodeCount={0} onlineNodeCount={0}>
      <ProjectBoard project={shown} tasks={boardTasks} agents={[sparky]} crews={[]} work={[]} onEdit={vi.fn()}
        desk={{ sparky: <SparkyPanel project={shown} sparky={sparky} tasks={boardTasks} computers={1} onNotice={vi.fn()} onRead={vi.fn()} /> }} />
    </AppShell>)
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => render([...settledTasks, pending], ['TASK-25']))
  const open = container.querySelector('.desk-rail-sparky')
  if (open !== null) await click(open)
  const badge = () => container.querySelector('.rail-tab[aria-current] .rail-count')
  expect(container.querySelector('.sparky-notes-count').textContent).toBe('1')
  expect(container.querySelector('.sparky-notes-summary').textContent).toBe('1 task')
  expect(container.querySelector('.sparky-presence-line').textContent).toContain('1 needs you')
  expect(badge().textContent).toBe('1')
  await act(async () => render([...settledTasks, { ...pending, status: 'Done' }], []))
  expect(container.querySelector('.sparky-notes')).toBeNull()
  expect(container.querySelector('.sparky-presence-line').textContent).toContain('nothing needs you')
  expect(badge()).toBeNull()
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
  expect(container.querySelector('.sparky-orb[data-phase="speaking"] .sparky-orb-job')).not.toBeNull()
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
  expect(container.querySelector('.sparky-presence-line').textContent).toBe('Watching 2 computers · 1 task running · 10 need you')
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
  await mount()
  await click(button('Review again 2', group('cancelled')))
  await click(button('Review again 2', dialog()))
  expect(api.coordination.act).toHaveBeenCalledWith('p', 'q5')
  expect(api.tasks.reviewAgain.mock.calls).toEqual([['t6']])
  expect(api.projects.sparky.did).toHaveBeenLastCalledWith('p', 'review-again', ['t5', 't6'], [], undefined)

  await click(button('Drop the wait', item('TASK-4')))
  await click(button('Drop the wait 1', dialog()))
  expect(api.coordination.act).toHaveBeenLastCalledWith('p', 'q4')
  expect(api.tasks.update).not.toHaveBeenCalled()
  await click(button('Drop the wait', item('TASK-10')))
  await click(button('Drop the wait 1', dialog()))
  expect(api.tasks.update).toHaveBeenCalledWith('t10', { parents: ['t11'] })
})

it('shows only the groups of the project\'s desk, and its greeting', async () => {
  api.desks.get.mockResolvedValue({ id: 'research', sparky: { greeting: 'I keep track of the research for you.', groups: ['look', 'decide', 'waiting', 'running'] } })
  await mount({ shown: { ...project, desk: { id: 'research', version: 1, name: 'Research' } } })
  expect(api.desks.get).toHaveBeenCalledWith('research')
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

it('keeps separate stopped-task cards actionable alongside a newer proposal', async () => {
  const proposal = (id, label) => ({
    id, role: 'assistant', at: NOW, content: label,
    card: { kind: 'proposal', available: true, intro: '', rows: [{ label, details: [] }] },
  })
  api.projects.sparky.history.mockResolvedValue([
    proposal('task-stop-rounds', 'Compare related diffs'),
    proposal('task-stop-decision', 'Prepare decision options'),
    proposal('regular-proposal', 'Create a task'),
  ])
  api.projects.sparky.decideProposal = vi.fn().mockResolvedValue()
  await mount()
  const actions = [...container.querySelectorAll('[aria-label="Proposed actions"]')]
  expect(actions.map(section => button('Do it', section).disabled)).toEqual([false, false, false])
  expect(api.projects.sparky.decideProposal).not.toHaveBeenCalled()
  await click(button('Do it', actions[0]))
  expect(api.projects.sparky.decideProposal).toHaveBeenCalledExactlyOnceWith('p', 'task-stop-rounds', true, 'button')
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
