// @vitest-environment jsdom
import { act, Profiler, useState, useSyncExternalStore } from 'react'
import { readFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { waitingNotice } from '../src/main/notices'
import { BoardStore } from '../src/renderer/src/work/activity-store'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { WorkStore, workStore } from '../src/renderer/src/work/work-store'
import { compactTaskState } from '../src/renderer/src/work/CompactTask'
import { MERGE_CARD_CONFLICT, REVIEW_AGAIN } from '../src/shared/review-exits'
import { ROUTER_STATUS_MAX_AGE_MS } from '../src/shared/routing'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
const renderCount = vi.hoisted(() => vi.fn())
vi.mock('react/jsx-dev-runtime', async importOriginal => {
  const runtime = await importOriginal()
  return { ...runtime, jsxDEV: (type, props, ...args) => {
    if (type === 'span' && props.className === 'board-count') renderCount(props.children)
    return runtime.jsxDEV(type, props, ...args)
  } }
})
const renderActivity = vi.hoisted(() => vi.fn())
const renderDialog = vi.hoisted(() => vi.fn())
vi.mock('../src/renderer/src/work/CardActivity', () => ({ CardActivity: ({ taskId, run }) => {
  renderActivity(taskId)
  return <span>{run?.activity ?? 'Working'}</span>
} }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({
  STATUSES: ['Backlog', 'In progress', 'Review', 'Done'],
  TaskDialog: ({ task, run, initiallyShowTerminal, onClose }) => {
    renderDialog(task.id)
    return <div role="dialog">{task.name}{run?.activity}{initiallyShowTerminal && 'Terminal opened'}{task.reviewNotice?.startsWith('The builder could not run:') && <button onClick={onClose}>Close test dialog</button>}</div>
  },
}))
const project = { id: 'p', name: 'Board', goal: '', review: 'agent' }
const task = { id: 't', projectId: 'p', code: 'TASK-42', name: 'A full task title', prompt: '', status: 'Backlog', priority: 'High', createdAt: 0, updatedAt: 0 }
const crews = [{ nodeId: 'local', short: 'Mac Studio', local: true, agents: [{ id: 'a', name: 'Codex Four' }] }]

it('shows a queued linked change on the full and compact card until the owner answers', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listeners = new Set()
  const studio = { id: 'studio', name: 'Mac Studio', taskChanges: [{ taskId: task.id }] }
  window.perkos = {
    nodes: { list: async () => [studio] },
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => root.render(<ProjectBoard project={project} tasks={[task]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const line = 'Queued for Mac Studio, will be applied when it answers.'
  expect(host.querySelector('.board-card').textContent).toContain(line)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const card = () => host.querySelector('.board-compact-task')
  expect(card().textContent).toContain(line)
  const answer = async taskChanges => act(async () => {
    for (const listener of listeners) listener({ type: 'nodes', nodes: [{ ...studio, taskChanges }] })
  })
  await answer([])
  expect(card().textContent).not.toContain(line)
  await answer([{ taskId: task.id, error: 'Finish editing first.' }])
  expect(card().querySelector('[role="alert"]').textContent).toBe('Send-back refused by Mac Studio. Finish editing first.')
})

it('assigns and starts the exact signed returned card from its borrowed seat', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const returned = { ...task, ownerNode: 'local', branch: 'perkos/borrowed-first', worktree: '/fixture/first' }
  const unrelated = { ...returned, id: 'other', code: 'TASK-43', branch: 'perkos/other', worktree: '/fixture/other' }
  const unstarted = { ...task, id: 'fresh', ownerNode: 'local', code: 'TASK-44' }
  const grant = (id, route) => ({
    direction: 'borrowed', peerName: 'Peer', usage: { tasks: 0, tokens: 0, minutes: 0 },
    grant: { id, seat: { modelRoute: route }, may: ['submit'], issuedAt: 0,
      limits: { until: Date.now() + 3_600_000, taskLimit: 4, tokenBudget: 100, minuteBudget: 60 } },
  })
  const returnedLendingChoices = vi.fn(async () => ({ [returned.id]: 'exact-grant' }))
  const update = vi.fn(async () => ({}))
  const start = vi.fn(async () => {})
  window.perkos = {
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => () => {},
    remote: { status: async () => ({ lendingGrants: [grant('exact-grant', 'Exact seat'), grant('other-grant', 'Other seat')] }) },
    tasks: { returnedLendingChoices, update, start },
    projects: { git: { status: async () => ({ repo: true, files: [] }) } },
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const render = async first => act(async () => {
    root.render(<ProjectBoard project={{ ...project, folder: '/fixture' }} localId="local" tasks={[first, unrelated, unstarted]}
      crews={crews} agents={[]} work={[]} onEdit={() => {}} />)
  })
  await render(returned)
  expect(returnedLendingChoices).toHaveBeenCalledWith(project.id)
  const rows = [...host.querySelectorAll('[aria-label="Borrowed builder seats"] > li')]
  const [exact, other] = rows.map(row => row.querySelector('select'))
  expect([...exact.options].map(option => option.value)).toEqual(['', returned.id, unstarted.id])
  expect([...other.options].map(option => option.value)).toEqual(['', unstarted.id])
  await act(async () => {
    exact.value = returned.id
    exact.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => rows[0].querySelector('button').click())
  expect(update).toHaveBeenCalledExactlyOnceWith(returned.id, { agentId: 'lending:exact-grant', ownerNode: 'local' })
  expect(start).not.toHaveBeenCalled()
  await render({ ...returned, agentId: 'lending:exact-grant' })
  const startButton = [...rows[0].querySelectorAll('button')].find(button => button.textContent === 'Start TASK-42')
  expect(startButton).toBeDefined()
  await act(async () => startButton.click())
  expect(start).toHaveBeenCalledExactlyOnceWith(returned.id)
  expect(update).toHaveBeenCalledTimes(1)
})

it('offers bulk merge review in the actual Review column without approving on open', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const mergeDecision = vi.fn()
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {}, tasks: { mergeDecision } }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const pr = 'https://github.com/a/b/pull/81'
  const ready = { ...task, status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr, approvedHead: 'abc',
    mergeRequest: { id: 'request', head: 'abc', pr, state: 'ready', summary: 'Reviewed change', reason: '' } }
  const settings = { ...project, review: 'person', merger: { nodeId: 'local', agentId: 'a', name: 'Studio' } }
  await act(async () => root.render(<ProjectBoard boards={new BoardStore(async id => ({ type: 'tasks', projectId: id, tasks: [ready] }))} project={settings} tasks={[ready]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const entry = [...host.querySelectorAll('.board-col[data-status="Review"] button')].find(button => button.textContent === 'Review ready merges (1)')
  expect(entry).toBeTruthy()
  await act(async () => entry.click())
  expect(host.querySelector('.bulk-merge-dialog').open).toBe(true)
  expect(host.querySelector('.bulk-merge-dialog').textContent).toContain(pr)
  expect(mergeDecision).not.toHaveBeenCalled()
})

it('shows the person-approved conflict and builder handoff on full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const pr = 'https://github.com/a/b/pull/367'
  const approved = {
    ...task, status: 'Review', pr, dispatchState: 'awaiting_merge', approvalBy: 'person', reviewNotice: 'Person decided.',
    mergeRequest: { id: 'card', pr, head: 'head', state: 'blocked', summary: '', reason: MERGE_CARD_CONFLICT },
    repair: { count: 3, times: [], done: [], version: 'test', note: '' },
  }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[approved]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const line = 'Its pull request conflicts with main. Sparky brings in main, then sends any conflicts to its builder.'
  expect(host.querySelector('.board-card-review').textContent).toBe(line)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task .board-card-review').textContent).toBe(line)
})

it('shows the assigned agent exclusion on full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const settings = { ...project, excludedBuildAgents: ['local:a'] }
  const assigned = { ...task, ownerNode: 'local', agentId: 'a' }
  await act(async () => root.render(<ProjectBoard project={settings} tasks={[assigned]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const line = 'Codex Four · Kept out of building in Project settings'
  expect(host.querySelector('.board-card-waits')?.textContent).toBe(line)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task .board-card-waits')?.textContent).toBe(line)
})

const routedProject = { ...project, router: { nodeId: 'local', name: 'Mac Studio', moves: true } }
const unknownBuilder = 'The reason this task has no builder is unknown. Check Nodes or choose a builder on this card.'
const busyBuilders = 'No eligible builder is free. Wait for a builder to free up or choose one on this card.'

function routingReport(whyNot, { router = 'local', at = Date.now(), projectId = project.id } = {}) {
  return {
    computer: { id: router },
    projects: [{ id: projectId, moves: true, whyNot }],
    statuses: Object.fromEntries(Object.keys(whyNot).map(id => [id, { nodeId: id, name: id === 'local' ? 'Mac Studio' : 'Build workstation', at }])),
  }
}

it.each([
  ['no router', project, undefined, 'No router is set for this project. Choose a builder on this card or set up routing in Project settings → Routing.'],
  ['watch-only routing', { ...routedProject, router: { ...routedProject.router, moves: false } }, undefined,
    'Routing only watches. In Project settings → Routing, use “Who routes” to choose a computer that moves tasks.'],
  ['another version', routedProject, () => routingReport({ local: 'no free slot', away: 'other version' }),
    'Build workstation is running an incompatible version. Update it in Nodes.'],
  ['reserved for merges', { ...routedProject, merger: { nodeId: 'local' }, router: { ...routedProject.router, settings: { mergerBuilds: 'never' } } },
    () => routingReport({ local: 'merger never builds', away: 'no free builder' }),
    'Mac Studio is reserved for merges. Choose a builder on another computer or change “The merging computer builds” in Project settings → Routing.'],
  ['an outdated merge reservation', routedProject, () => routingReport({ local: 'merger never builds' }), unknownBuilder],
  ['no free eligible builder', routedProject, () => routingReport({ local: 'no free slot', away: 'no free builder' }), busyBuilders],
  ['no eligible builder', routedProject, () => routingReport({ local: 'no builder' }),
    'No builder meets this project’s requirements. Check allowed builders in Project settings → Routing and the project’s access level.'],
  ['unavailable status', routedProject, async () => { throw new Error('Router unavailable') }, unknownBuilder],
  ['outdated status', routedProject, () => routingReport({ local: 'no free builder' }, { at: Date.now() - ROUTER_STATUS_MAX_AGE_MS - 1000 }), unknownBuilder],
  ['unanswered computer', routedProject, () => routingReport({ local: 'no free builder', away: 'not answering' }), unknownBuilder],
  ['one eligible computer', routedProject, () => routingReport({ local: 'no free builder', away: null }), unknownBuilder],
  ['another project', routedProject, () => routingReport({ local: 'no free slot' }, { projectId: 'other' }), unknownBuilder],
])('explains %s in the assignment status on both board views', async (_, settings, report, line) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const overview = vi.fn(report)
  window.perkos = { router: { overview }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => root.render(<ProjectBoard project={settings} tasks={[task]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card .board-card-agent').textContent).toBe(line)
  expect(overview).toHaveBeenCalledTimes(settings.router?.moves === true ? 1 : 0)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task .board-card-agent').textContent).toBe(line)
})

it('refreshes pending placement from its linked router and clears the reason after placement', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  try {
    const localOverview = vi.fn()
    const call = vi.fn().mockImplementationOnce(() => routingReport({ local: 'no free slot', away: 'no free builder' }, { router: 'away' }))
      .mockImplementation(() => routingReport({ local: null, away: 'no free builder' }, { router: 'away' }))
    window.perkos = { router: { overview: localOverview }, nodes: { call }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
    host = document.createElement('div'); document.body.append(host); root = createRoot(host)
    const settings = { ...routedProject, router: { nodeId: 'away', name: 'Build workstation', moves: true } }
    const pending = { ...task, ownerNode: 'local', placement: { at: Date.now() } }
    const render = task => act(async () => root.render(<ProjectBoard project={settings} tasks={[task]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
    const assignment = () => host.querySelector('.board-card-agent').textContent
    await render(pending)
    expect(call).toHaveBeenCalledWith('away', 'router.overview')
    expect(localOverview).not.toHaveBeenCalled()
    expect(assignment()).toBe(busyBuilders)
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(assignment()).toBe(unknownBuilder)
    await render({ ...pending, placement: undefined })
    expect(assignment()).toBe('Sparky picks')
    await render({ ...pending, placement: undefined, agentId: 'a' })
    expect(assignment()).toBe('Codex Four')
  } finally {
    vi.useRealTimers()
  }
})

it('shows the assigned model on queued and starting cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const agent = { ...crews[0].agents[0], runtime: 'codex', model: '', observedRuntime: { model: 'gpt-6.2-sol', modelSource: 'reported' } }
  const assigned = { ...task, agentId: agent.id, status: 'In progress' }
  const renderCard = async (dispatchState, model = '', observedRuntime, saved = agent.observedRuntime) => {
    const taskCrews = [{ ...crews[0], agents: [{ ...agent, model, observedRuntime: saved }] }]
    await act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...assigned, dispatchState, observedRuntime }]} crews={taskCrews} agents={[]} work={[]} onEdit={() => {}} />))
    return host.querySelector('.board-card-agent').textContent
  }
  expect(await renderCard('queued')).toContain('Default: gpt-6.2-sol')
  expect(await renderCard('queued', '', undefined, { model: 'catalog-model', modelSource: 'expected' })).toContain('Default: catalog-model')
  expect(await renderCard('working', '', { model: '', modelSource: 'default' })).toContain('Default: gpt-6.2-sol')
  expect(await renderCard('working', '', { model: 'gpt-6.2-astra', modelSource: 'reported' })).toBe('Codex Four · gpt-6.2-astra')
  expect(await renderCard('queued', 'configured-model')).toBe('Codex Four · configured-model')
})

it('updates the local activity snapshot when a task enters or leaves checks', () => {
  const store = new WorkStore()
  const run = { taskId: 't', projectId: 'p', agentId: 'a', state: 'working', text: '', taskLabel: 'TASK-42' }
  expect(store.replace([run])).toBe(true)
  expect(store.replace([{ ...run, phase: 'checks' }])).toBe(true)
  expect(store.assignments[0]).toMatchObject({ taskLabel: 'TASK-42', phase: 'checks' })
  expect(store.replace([{ ...run, phase: 'checks', activity: 'Running tests' }])).toBe(false)
  expect(store.replace([run])).toBe(true)
  expect(store.assignments[0]).not.toHaveProperty('phase')
})

it('uses short labels for waiting, working, queued, reviewing, merging, attention and merged work', () => {
  const state = (patch, run, blockers, asked) => compactTaskState(project, { ...task, ...patch }, crews, run, blockers, asked)
  expect(state({}, undefined, [{ code: 'TASK-41' }]).label).toBe('Waiting for TASK-41')
  expect(state({ agentId: 'a', dispatchState: 'working' }).label).toBe('Codex · Mac Studio')
  expect(state({ dispatchState: 'queued' }).kind).toBe('queued')
  expect(state({ status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing' }] }).label).toBe('reviewing')
  expect(state({ status: 'Review', dispatchState: 'awaiting_merge' }).label).toBe('merging')
  expect(state({ status: 'Review' }).label).toBe('needs you')
  expect(state({ status: 'Review', mergeRequest: { state: 'ready' } }).label).toBe('needs you')
  expect(state({}, undefined, [], true).kind).toBe('attention')
  expect(state({ status: 'Done', pr: 'https://github.com/a/b/pull/288' }).label).toBe('merged PR #288')
  expect(state({ status: 'Done', reviewClosed: true, pr: 'https://github.com/a/b/pull/288' }).label).toBe('done')
  expect(state({ status: 'Done', completion: { kind: 'closed-without-merge' }, pr: 'https://github.com/a/b/pull/288' }).label).toBe('done')
  expect(state({ status: 'Done', dispatchState: 'failed', reviewNotice: 'Waiting for you: checks: Tests' }, undefined, [], true))
    .toEqual({ kind: 'done', label: 'done' })
  expect(state({ status: 'Review', reviewNotice: 'Merged by Sparky', pr: 'https://github.com/a/b/pull/288' }).label).toBe('merged PR #288')
})

let root, host
const dialogOpeners = new WeakMap()
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function () {
    dialogOpeners.set(this, document.activeElement)
    this.open = true
  })
  HTMLDialogElement.prototype.close = vi.fn(function () {
    this.open = false
    dialogOpeners.get(this)?.focus()
  })
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  host?.remove()
  root = undefined
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
})

it('shows scheduler capacity, model, and access waits as Waiting in both card views', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const retryAt = Date.now() + 60_000
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const notices = [
    'Waits: every builder slot is taken (1 of 1 working)',
    'Waiting for a builder. Assigned builder does not have a ready model.',
    'Waiting for a builder. Assigned builder: Access check failed for editing files.',
  ]
  const tasks = notices.map((waitNotice, index) => ({ ...task, id: String(index), code: 'TASK-' + index, ownerNode: 'local', waitNotice }))
  window.perkos = {
    coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {},
    tasks: { buildWaits: async () => ({
      [tasks[2].id]: { ownerNode: 'local', notice: notices[2], accessCheckRetryAt: retryAt },
      'old-owner': { ownerNode: 'linked', notice: notices[2], accessCheckRetryAt: retryAt },
      expired: { ownerNode: 'local', notice: notices[2], accessCheckRetryAt: Date.now() - 1 },
    }) },
  }
  const staleDates = [
    { ...tasks[2], id: 'old-owner', code: 'OLD-OWNER' },
    { ...tasks[2], id: 'expired', code: 'EXPIRED' },
  ]
  const active = { ...task, id: 'active', code: 'ACTIVE', status: 'In progress', dispatchState: 'working', waitNotice: notices[0] }
  const done = { ...task, id: 'closed', code: 'CLOSED', status: 'Done', waitNotice: notices[0] }
  const stale = { ...task, id: 'other', code: 'OTHER', waitNotice: 'Informational note from an earlier stage.' }
  const state = current => compactTaskState(project, current, crews)
  expect(state({ ...active, status: 'Backlog', dispatchState: 'queued' }).kind).toBe('queued')
  expect(state({ ...active, status: 'Review', dispatchState: 'awaiting_merge' }).kind).toBe('merging')
  expect(state({ ...tasks[0], dispatchState: 'held' }).kind).toBe('ready')
  expect(compactTaskState(project, tasks[0], crews, undefined, [], true).kind).toBe('attention')
  await act(async () => root.render(<ProjectBoard project={project} tasks={[...tasks, ...staleDates, active, done, stale]}
    crews={crews.map(crew => ({ ...crew, offline: false }))} agents={[]} work={[]} onEdit={() => {}} />))

  const card = name => [...host.querySelectorAll('.board-card')].find(item => item.querySelector('.board-card-name')?.textContent.startsWith(name))
  const pill = name => card(name).querySelector('.board-state-pill')
  const expectWaiting = () => notices.forEach((notice, index) => {
    const name = 'TASK-' + index
    expect(pill(name)?.dataset.state).toBe('waiting')
    expect(pill(name).textContent).toBe('Waiting')
    expect(card(name).textContent).toContain(notice)
    expect(card(name).querySelector('[aria-label="Running now"]')).toBeNull()
    expect(card(name).querySelector('time')?.dateTime).toBe(index === 2 ? new Date(retryAt).toISOString() : undefined)
  })
  const expectStaleDatesAbsent = () => {
    expect(card('OLD-OWNER').querySelector('time')).toBeNull()
    expect(card('EXPIRED').querySelector('time')).toBeNull()
  }
  expectWaiting()
  expectStaleDatesAbsent()
  expect(pill('ACTIVE')?.dataset.state).toBe('working')
  expect(pill('CLOSED')?.dataset.state).toBe('done')
  expect(pill('OTHER')?.dataset.state).toBe('ready')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expectWaiting()
  expectStaleDatesAbsent()
  await act(async () => root.render(<ProjectBoard project={project} tasks={[...tasks, ...staleDates, active, done, stale]}
    crews={crews.map(crew => ({ ...crew, offline: false, permissionEnded: Date.now() }))} agents={[]} work={[]} onEdit={() => {}} />))
  expect(card('TASK-2').textContent).toContain(notices[2])
  expect(card('TASK-2').querySelector('time')).toBeNull()
  await act(async () => root.render(<ProjectBoard project={project} tasks={[...tasks, ...staleDates, active, done, stale]}
    crews={crews.map(crew => ({ ...crew, offline: true }))} agents={[]} work={[]} onEdit={() => {}} />))
  expect(card('TASK-2').querySelector('time')).toBeNull()
})

it('keeps the status line above the board as builders go from busy to idle and filters cards', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const waitingGroups = [
    { kind: 'merge', count: 1, taskIds: ['merge'] },
    { kind: 'parent', count: 1, taskIds: ['child'], parents: ['TASK-42'] },
  ]
  window.perkos = {
    home: { workload: async () => busy ? {} : { idleReason: 'Nothing is ready to build.', waitingGroups } },
    coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {},
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const tasks = [
    { ...task, id: 'merge', status: 'Review', dispatchState: 'awaiting_merge' },
    { ...task, id: 'child', name: 'Dependent work', parents: ['merge'] },
  ]
  const render = tasks => act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  let busy = true
  await render([
    ...tasks,
    { ...task, id: 'running', status: 'In progress' },
    { ...task, id: 'past', cycleId: 'p:cycle:2' },
  ])
  const line = host.querySelector('.board-builder-idle')
  expect(line.textContent).toBe('1 in progress, 1 in review, 1 in backlog.')
  expect(line.title).toBe(line.textContent)
  expect(line.nextElementSibling).toBe(host.querySelector('.board-columns'))
  busy = false
  await render(tasks)
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  expect(host.querySelector('.board-builder-idle')).toBe(line)
  expect(line.textContent).toBe('Nothing is ready to build. 1 waits for its merge, 1 waits for TASK-42.')
  expect(line.title).toBe(line.textContent)
  await act(async () => line.querySelector('button').click())
  expect(line.title).toBe(line.textContent)
  expect(host.querySelectorAll('.board-card')).toHaveLength(1)
  expect(host.querySelector('.board-card').textContent).toContain(task.name)
  await act(async () => [...line.querySelectorAll('button')].find(button => button.textContent === 'Show all cards').click())
  expect(host.querySelectorAll('.board-card')).toHaveLength(2)
})

it('shows one state pill on each full card and highlights tasks waiting for the person', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const cases = [
    ['ready', 'Ready', { code: 'TASK-41' }],
    ['waiting', 'Waiting for TASK-41', { parents: ['ready'] }],
    ['working', 'Working', { status: 'In progress' }],
    ['queued', 'Queued', { status: 'In progress', dispatchState: 'queued', connectionRetry: { drops: 2, at: 1 }, waitNotice: 'The model service dropped the connection. Trying again at 15:12 (2 of 5)' }],
    ['reviewing', 'Reviewing', { status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing' }] }],
    ['merging', 'Merging', { status: 'Review', dispatchState: 'awaiting_merge' }],
    ['attention', 'Needs you', { status: 'Review' }],
    ['stopped', 'Stopped', { status: 'In progress', dispatchState: 'failed', error: 'Try again manually' }],
    ['done', 'Done', { status: 'Done' }],
  ]
  const tasks = cases.map(([id, , patch]) => ({ ...task, id, name: id, ...patch }))
  const work = [{ taskId: 'working', projectId: project.id, agentId: 'a', state: 'working', text: '' }]
  await act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={crews} agents={[]} work={work} onEdit={() => {}} />))
  expect(host.querySelectorAll('.board-state-pill')).toHaveLength(cases.length)
  expect(host.textContent).toContain('The model service dropped the connection. Trying again at 15:12 (2 of 5)')
  for (const [kind, label] of cases) {
    const pill = host.querySelector(`.board-card-heading > .board-state-pill[data-state="${kind}"]`)
    expect(pill.textContent).toBe(label)
    expect(pill.querySelector('i').getAttribute('aria-hidden')).toBe('true')
    expect(pill.closest('.board-card').dataset.needsYou).toBe(String(kind === 'attention' || kind === 'stopped'))
  }
})

it('marks only active local and connected remote builds in both board views', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const computers = [
    ...crews,
    { nodeId: 'mini', short: 'Mac mini', agents: [], offline: false },
    { nodeId: 'offline', short: 'Offline computer', agents: [], offline: true, lastSeenAt: Date.UTC(2026, 11, 11, 13) },
  ]
  const inProgress = { ...task, status: 'In progress' }
  const tasks = [
    { ...inProgress, id: 'local-run', code: 'TASK-41', ownerNode: 'local' },
    { ...inProgress, id: 'remote-run', code: 'TASK-42', ownerNode: 'mini', dispatchState: 'working' },
    { ...inProgress, id: 'queued', code: 'TASK-43', ownerNode: 'mini', dispatchState: 'queued' },
    { ...inProgress, id: 'idle', code: 'TASK-44', ownerNode: 'local' },
    { ...inProgress, id: 'offline-run', code: 'TASK-45', ownerNode: 'offline', dispatchState: 'working' },
    { ...inProgress, id: 'retry', code: 'TASK-46', ownerNode: 'mini', dispatchState: 'working', connectionRetry: { drops: 1, at: 1 }, waitNotice: 'Retrying soon' },
  ]
  const work = [{ taskId: 'local-run', projectId: project.id, agentId: 'a', state: 'working', text: '' }]
  const render = run => act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={computers} agents={[]} work={run} onEdit={() => {}} />))
  const markedTitles = () => [...host.querySelectorAll('.board-card-name [aria-label="Running now"]')]
    .map(dot => dot.parentElement.textContent.split(' ')[0])

  const offlineCard = () => [...host.querySelectorAll('.board-card')].find(card => card.textContent.includes('TASK-45'))
  const assertOfflineWait = () => {
    expect(offlineCard().textContent).toContain('Waiting for Offline computer to come online.')
    expect(offlineCard().querySelector('time').dateTime).toBe('2026-12-11T13:00:00.000Z')
  }

  await render(work)
  expect(markedTitles()).toEqual(['TASK-41', 'TASK-42'])
  expect(offlineCard().querySelector('.board-state-pill').textContent).toBe('Computer offline')
  expect(offlineCard().dataset.working).toBe('false')
  assertOfflineWait()
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(markedTitles()).toEqual(['TASK-41', 'TASK-42'])
  assertOfflineWait()
  await render([{ ...work[0], state: 'queued' }])
  expect(markedTitles()).toEqual(['TASK-42'])
})

it('keeps Done cards free of stale build activity and waits', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const computers = [...crews, { nodeId: 'mini', short: 'Mac mini', agents: [], offline: false }]
  const done = { ...task, status: 'Done', ownerNode: 'mini', agentName: 'Builder' }
  const tasks = [
    { ...done, id: 'working', code: 'TASK-41', dispatchState: 'working' },
    { ...done, id: 'queued', code: 'TASK-42', dispatchState: 'queued', waitNotice: 'Waiting for a stale slot.' },
    { ...done, id: 'stopped', code: 'TASK-43', dispatchState: 'failed', error: 'An earlier run failed.' },
    { ...done, id: 'live', code: 'TASK-44', ownerNode: 'local' },
  ]
  const work = [{ taskId: 'live', projectId: project.id, agentId: 'a', state: 'working', text: 'Stale running text.' }]
  await act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={computers} agents={[]} work={work} onEdit={() => {}} />))

  const cards = () => [...host.querySelectorAll('.board-card')]
  expect(cards()).toHaveLength(4)
  for (const card of cards()) {
    expect(card.querySelector('.board-state-pill')?.textContent).toBe('Done')
    expect(card.dataset.working).toBe('false')
  }
  const assertNoActivity = () => {
    for (const card of cards()) {
      expect(card.querySelector('[aria-label="Running now"]')).toBeNull()
      expect(card.textContent).not.toMatch(/is working|Waiting for|earlier run failed|Stale running text/i)
    }
  }
  assertNoActivity()
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(cards()).toHaveLength(4)
  assertNoActivity()
})

it('shows the merge checks on a Done card and labels earlier checks when merge proof is missing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const pr = 'https://github.com/a/b/pull/538'
  const proof = [{ label: 'Tests', status: 'failed', at: 1 }]
  const done = { ...task, status: 'Done', pr, proof }
  const render = patch => act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...done, ...patch }]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const line = () => host.querySelector('.board-card-checks')
  await render({})
  expect(line().textContent).toBe('Earlier attempt · 1 of 1 check failed')
  expect(line().dataset.earlier).toBe('true')
  expect(line().dataset.failed).toBe('false')
  await render({ mergeChecks: { pr, passed: 1 } })
  expect(line().textContent).toBe('Merge check passed')
  expect(line().dataset.earlier).toBeUndefined()
  await render({ mergeChecks: { pr: 'https://github.com/a/b/pull/537', passed: 1 } })
  expect(line().textContent).toBe('Earlier attempt · 1 of 1 check failed')
  await render({ mergeRequest: { id: 'merge', pr, head: 'approved', state: 'merged', summary: '', reason: '', checksPassed: 2 }, proof: [] })
  expect(line().textContent).toBe('All 2 merge checks passed')
  await render({ pr: undefined })
  expect(line().textContent).toBe('1 of 1 check failed')
  expect(line().dataset.failed).toBe('true')
  expect(line().dataset.earlier).toBeUndefined()
  await render({ status: 'Review' })
  expect(line().textContent).toBe('1 of 1 check failed')
  expect(line().dataset.failed).toBe('true')
})

it('shows missing captures separately on full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const checked = { ...task, status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing' }], proof: [
    { label: 'Tests', status: 'passed' },
    { label: 'Screenshot 1', status: 'skipped', captureToolFailure: 'Render frame disposed' },
    { label: 'Screenshot 2', status: 'failed' },
  ] }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[checked]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const checks = () => [...host.querySelectorAll('.board-card-checks')].map(line => line.textContent)
  expect(checks()).toEqual(['1 of 2 checks failed', '1 capture could not be taken'])
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(checks()).toEqual(['1 of 2 checks failed', '1 capture could not be taken'])
})

it('offers all three blocked-proof actions on full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const approve = vi.fn(async () => {})
  window.perkos = { tasks: { approve }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const notice = 'The builder could not run: npm run desktop-proof. Run it here, approve without it, or change the task.'
  const tasks = [{ ...task, status: 'Review', result: 'Handed in', reviewNotice: notice }]
  await act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  for (const selector of ['.board-card', '.board-compact-task']) {
    if (selector === '.board-compact-task') await act(async () => host.querySelector('[aria-label="Compact view"]').click())
    const card = host.querySelector(selector)
    const action = label => [...card.querySelectorAll('button')].find(button => button.textContent === label)
    expect(card.textContent).toContain(notice)
    await act(async () => action('Run it here').click())
    expect(host.querySelector('[role="dialog"]').textContent).toContain('Terminal opened')
    await act(async () => host.querySelector('[role="dialog"] button').click())
    await act(async () => action('Change the task').click())
    expect(host.querySelector('[role="dialog"]').textContent).not.toContain('Terminal opened')
    await act(async () => host.querySelector('[role="dialog"] button').click())
    await act(async () => action('Approve without it').click())
  }
  expect(approve.mock.calls).toEqual([[task.id], [task.id]])
})

it('shows when a passing check was reused in both card layouts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const note = 'Reused the passing run from 15:02 (same code)'
  const tasks = [{ ...task, status: 'Review', proof: [{ label: 'Tests', status: 'passed', command: 'npm test', reusedFrom: 1, note, at: 2 }] }]
  await act(async () => root.render(<ProjectBoard project={project} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card').textContent).toContain(note)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task').textContent).toContain(note)
})

it('pulses only moving pills and only when reduced motion is off', () => {
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const animations = css.split('\n').filter(line => line.includes('.board-state-pill') && line.includes('animation:'))
  expect(animations).toHaveLength(1)
  expect(animations[0]).toContain('will-change: opacity')
  expect([...animations[0].matchAll(/data-state='(\w+)'/g)].map(match => match[1])).toEqual(['working', 'reviewing', 'merging'])
  expect(css).toContain(`@media (prefers-reduced-motion: no-preference) {\n${animations[0]}\n}`)
  expect(css).toContain(".board-card[data-needs-you='true']:not(.board-compact-task) { border-color: var(--ember-soft); box-shadow: var(--shadow-style, inset 3px 0 0 var(--ember-soft)); }")
})

it('shows that a fresh review follows an edit even when checks passed and self-repair is off', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const edited = { ...task, status: 'Review', reviewNotice: REVIEW_AGAIN, proof: [{ label: 'Tests', status: 'passed' }] }
  await act(async () => root.render(<ProjectBoard project={{ ...project, review: 'reviewer', selfRepair: false }} tasks={[edited]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card').textContent).toContain('Edited · a new review follows')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const card = host.querySelector('.board-compact-task')
  expect(card.textContent).toContain('Edited · a new review follows')
  expect(card.dataset.needsYou).toBe('false')
})

it('keeps a Review card waiting when its parent is unfinished', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const review = { ...task, id: 'review', status: 'Review', parents: [task.id] }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[task, review]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const column = host.querySelector('[data-status="Review"]')
  expect(column.querySelector('header').textContent).toContain('1 waiting')
  expect(column.querySelector('.board-compact-task').dataset.needsYou).toBe('false')
})

it('shows forced update timing only on a held task card', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const ownerNode = crews[0].nodeId
  const held = { ...task, id: 'held', ownerNode, status: 'In progress', dispatchState: 'after_update' }
  const computer = { ...crews[0], updateForcedUntil: Date.now() + 7 * 60_000 }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...task, ownerNode }, held]} crews={[computer]} agents={[]} work={[]} onEdit={() => {}} />))
  const line = 'Starts after this computer updates (forced, about 7 min)'
  expect(host.querySelector('[data-status="In progress"]').textContent).toContain(line)
  expect(host.querySelector('[data-status="Backlog"]').textContent).not.toContain(line)
})

it('counts Review cards without a reviewer as waiting and queued reviews as reviewing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const waiting = { ...task, status: 'Review', reviewNotice: 'No reachable reviewer other than the author.' }
  const queued = { ...task, id: 'queued', status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'queued' }] }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[waiting, queued]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('[data-status="Review"] .compact-breakdown').textContent).toBe('· 1 waiting · 1 reviewing')
  expect(compactTaskState(project, waiting, crews)).toEqual({ kind: 'waiting', label: 'Waiting for a reviewer' })
})

it('switches and remembers each project, counts queues, opens tasks and moves focus', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const tasks = [task, { ...task, id: 'wait', parents: ['t'] }, { ...task, id: 'work', status: 'In progress', agentId: 'a', dispatchState: 'working' }, { ...task, id: 'queue', status: 'In progress', dispatchState: 'queued' }, { ...task, id: 'review', status: 'Review' }, ...Array.from({ length: 37 }, (_, i) => ({ ...task, id: `done-${i}`, name: `Done ${i}`, status: 'Done', updatedAt: i }))]
  const render = async (p = project) => act(async () => root.render(<ProjectBoard project={p} tasks={tasks.map(t => ({ ...t, projectId: p.id }))} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const click = async el => act(async () => el.click())
  const toggle = () => host.querySelector('[aria-label="Compact view"]')
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  expect(host.querySelectorAll('.board-card')).toHaveLength(42)
  await click(toggle())
  expect(toggle().textContent).toBe('Full')
  const column = status => host.querySelector(`[data-status="${status}"]`)
  expect(column('In progress').querySelector('header').textContent).toContain('In progress 2· 1 working · 1 queued')
  expect(column('Backlog').querySelector('header').textContent).toContain('2· 1 waiting')
  expect(column('Done').querySelectorAll('.board-compact-task')).toHaveLength(37)
  expect(column('Done').querySelector('.compact-title').textContent).toBe('TASK-42 Done 36')
  expect(column('Review').querySelectorAll('[data-needs-you="true"]')).toHaveLength(1)
  const rows = column('Backlog').querySelectorAll('.board-compact-task')
  expect(rows[0].querySelector('.compact-title').title).toBe(`${task.code} ${task.name}`)
  expect(rows[0].querySelector('.priority').dataset.priority).toBe('High')
  rows[0].focus()
  await act(async () => rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  expect(document.activeElement).toBe(rows[1])
  await act(async () => rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })))
  expect(document.activeElement).toBe(rows[0])
  await click(rows[0])
  expect(host.querySelector('[role="dialog"]').textContent).toBe(task.name)
  await render({ ...project, id: 'other' })
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  await act(async () => root.unmount()); root = createRoot(host)
  await render()
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  await click(toggle())
  expect(host.querySelectorAll('.board-card')).toHaveLength(42)
})

it('mounts Done in batches and resets the batch when the project or cycle changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const observations = new Map()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback }
    observe(target) {
      this.target = target
      observations.set(target, this.callback)
    }
    disconnect() { observations.delete(this.target) }
  })
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const render = p => {
    const tasks = p.cycles.flatMap(cycle => ['Done', 'Backlog'].flatMap(status =>
      Array.from({ length: 33 }, (_, index) => ({
        ...task, id: `${cycle.id}-${status}-${index}`, projectId: p.id, cycleId: cycle.id, status,
      }))))
    return act(async () => root.render(<ProjectBoard project={p} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  }
  const cards = () => host.querySelectorAll('[data-status="Done"] .board-card')
  const approachEnd = async () => {
    const end = host.querySelector('[data-status="Done"] .board-cards > li:last-child')
    await act(async () => observations.get(end)([{ isIntersecting: true }]))
  }
  const withCycles = { ...project, currentCycleId: 'current', cycles: [
    { id: 'past', number: 1, startedAt: 0, closedAt: 1 },
    { id: 'current', number: 2, startedAt: 1 },
  ] }
  await render(withCycles)
  expect(cards()).toHaveLength(10)
  expect(host.querySelectorAll('[data-status="Backlog"] .board-card')).toHaveLength(20)
  await approachEnd()
  expect(cards()).toHaveLength(20)
  const select = host.querySelector('button[aria-label="Cycle"]')
  await act(async () => select.click())
  await act(async () => host.querySelector('[role="listbox"][aria-label="Cycle"] [role="option"]').click())
  expect(cards()).toHaveLength(10)
  await approachEnd()
  expect(cards()).toHaveLength(20)
  await render({ ...withCycles, id: 'other' })
  expect(cards()).toHaveLength(10)
})

it('shows a compact task as a small card: title, the full card\'s stage bar, one status line and the footer, without the description', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const checked = { ...task, id: 'checked', code: 'TASK-56', name: 'Reuse the installed dependencies', prompt: 'SECRET DESCRIPTION', status: 'Review', agentId: 'a', agentName: 'Codex Four', reviewNotice: 'Extra notice line', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing', agentId: 'a', agentName: 'Codex Four' }],pr: 'https://github.com/a/b/pull/305', proof: [{ label: 'Tests', status: 'passed' }, { label: 'Types', status: 'passed' }] }
  const asked = { ...task, id: 'asked', code: 'TASK-57', status: 'Review' }
  const tasks = [checked, asked]
  const crew2 = [...crews, { nodeId: 'other', short: 'Mac mini', agents: [] }]
  const render = async () => act(async () => root.render(<ProjectBoard project={{ ...project, id: 'compact-card' }} tasks={tasks.map(t => ({ ...t, projectId: 'compact-card' }))} crews={crew2} agents={[]} work={[]} onEdit={() => {}} />))
  await render()
  const full = host.querySelector('.board-card')
  const fullSteps = [...full.querySelectorAll('.board-card-steps *')].map(el => el.textContent)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const card = host.querySelector('.board-compact-task')
  expect(card.querySelector('.compact-title').textContent).toBe('TASK-56 Reuse the installed dependencies')
  expect([...card.querySelectorAll('.board-card-steps *')].map(el => el.textContent)).toEqual(fullSteps)
  expect(card.textContent).not.toContain('SECRET DESCRIPTION')
  expect(card.textContent).not.toContain('Extra notice line')
  expect(card.querySelector('.board-card-pr')).toBeNull()
  expect(card.querySelectorAll('.board-card-checks, .board-card-waits, .board-card-review, .board-card-done, .board-card-repair, .board-card-live')).toHaveLength(1)
  expect(card.querySelector('.board-card-checks').textContent).toBe('All 2 checks passed')
  expect(card.querySelector('.priority').textContent).toBe('High')
  expect(card.querySelector('.board-card-foot').textContent).toContain('Codex Four')
  expect(card.querySelector('.board-card-foot').textContent).toContain('Mac')
  expect(card.dataset.needsYou).toBe('false')
  expect(host.querySelectorAll('[data-needs-you="true"]')).toHaveLength(1)
})

it('marks notice tasks on memoized full and compact cards and in column counts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const tasks = ['one', 'two', 'three'].map(id => ({ ...task, id, name: id }))
  const onEdit = () => {}
  const render = open => act(async () => root.render(
    <ProjectBoard project={project} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={onEdit} open={open} />
  ))
  const marked = () => [...host.querySelectorAll('.board-card[data-needs-you="true"]')]
    .map(card => card.querySelector('.board-card-name').textContent)

  await render()
  expect(marked()).toEqual([])
  await render({ taskIds: ['one', 'three'], version: 1 })
  expect(marked()).toEqual(['TASK-42 one', 'TASK-42 three'])
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(marked()).toEqual(['TASK-42 one', 'TASK-42 three'])
  expect(host.querySelector('[data-status="Backlog"] .compact-breakdown').textContent).toContain('2 needs you')
  await render({ taskIds: ['two', 'three'], version: 2 })
  expect(marked()).toEqual(['TASK-42 two', 'TASK-42 three'])
})

it('keeps the needs-you highlight on hover and shows the full card\'s own line', async () => {
  const lines = readFileSync('src/renderer/src/styles.css', 'utf8').split('\n')
  const need = lines.find(line => line.startsWith(".board-card.board-compact-task[data-needs-you='true']"))
  // Three class/attribute selectors against hover's two (class + pseudo-class): the highlight wins on hover.
  expect(need).toContain('border-color: var(--ember-soft)')
  expect(need).toContain('inset 3px 0 0 var(--warn)')
  expect(lines.some(line => line.startsWith('.board-card:hover'))).toBe(true)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const failed = { ...task, id: 'f', status: 'Review', dispatchState: 'failed', error: 'boom' }
  const split = { ...task, id: 's', status: 'Review', conflicts: [{ field: 'name' }] }
  const normal = { ...task, id: 'n', status: 'Review', reviewAttempt: 'r', reviews: [{ id: 'r', state: 'reviewing', agentName: 'X' }] }
  await act(async () => root.render(<ProjectBoard project={{ ...project, id: 'hover' }} tasks={[failed, split, normal].map(t => ({ ...t, projectId: 'hover' }))} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const fullError = host.querySelector('.board-card-error').textContent
  const fullReviews = host.querySelectorAll('.board-card-review')
  const fullNormal = fullReviews[fullReviews.length - 1].textContent
  expect(fullError).toBe('Stopped trying: boom')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const cards = [...host.querySelectorAll('.board-compact-task')]
  expect(cards[0].querySelector('.board-card-error').textContent).toBe(fullError)
  expect(cards[0].dataset.needsYou).toBe('true')
  expect(cards[0].textContent).not.toContain('needs you')
  expect(cards[1].querySelector('.board-card-conflict').textContent).toBe('Changed on two computers')
  expect(cards[1].dataset.needsYou).toBe('true')
  expect(cards[2].dataset.needsYou).toBe('false')
  expect(host.querySelector('[data-status="Review"] .compact-breakdown').textContent).toContain('2 needs you')
  expect(fullNormal).not.toBe('')
  expect(cards[2].querySelector('.board-card-review').textContent).toBe(fullNormal)
})

it('shows each merge waiting for the person with the same line as its full card', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const merging = { ...project, id: 'mrg', merger: { nodeId: 'merger', name: 'Merger' } }
  const request = (id, state, reason = '') => ({ id, pr: `https://github.com/a/b/pull/${id}`, state, reason, summary: '' })
  const tasks = [['1', 'ready'], ['2', 'blocked', 'checks failed'], ['3', 'dismissed']].map(([id, state, reason]) =>
    ({ ...task, id: `m${id}`, code: `TASK-${id}`, projectId: 'mrg', status: 'Review', dispatchState: 'awaiting_merge', mergeRequest: request(id, state, reason) }))
  const render = tasks => act(async () => root.render(<ProjectBoard project={merging} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  await render(tasks)
  const full = [...host.querySelectorAll('.merge-approval .board-card-live')].map(node => node.textContent)
  expect(full).toHaveLength(3)
  expect(full[1]).toBe('Merge blocked:checks failed')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  const cards = [...host.querySelectorAll('.board-compact-task')]
  expect(cards.map(card => card.querySelector('.board-card-live').textContent)).toEqual(full)
  for (const card of cards) {
    expect(card.dataset.needsYou).toBe('true')
    expect(card.querySelector('.board-card-review')).toBeNull()
  }
  expect(host.querySelector('[data-status="Review"] .compact-breakdown').textContent).toContain('3 needs you')

  const ownerTask = { ...tasks[0], ownerNode: 'local', ownerName: 'Mac Studio' }
  await render([ownerTask, ...tasks.slice(1)])
  await render([{ ...ownerTask, approvalBy: 'reviewer' }, ...tasks.slice(1)])
  expect(cards[0].querySelector('.board-card-live').textContent).toBe('Merging on Mac Studio')
  expect(cards[0].dataset.needsYou).toBe('false')
  await render([{ ...ownerTask, approvalBy: 'reviewer', reviewNotice: REVIEW_AGAIN, conflicts: [{ field: 'name' }] }, ...tasks.slice(1)])
  expect(cards[0].dataset.needsYou).toBe('true')
  expect(cards[0].querySelector('.board-card-live').textContent).toBe('Merging on Mac Studio')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-card .board-card-live').textContent).toBe('Merging on Mac Studio')
})

it('redraws a changed task and only updates counts when tasks move between columns', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const working = { ...task, status: 'In progress', agentId: 'a', dispatchState: 'working' }
  const other = { ...working, id: 'other', name: 'Other task', createdAt: 1 }
  const boards = new BoardStore(async projectId => ({ type: 'tasks', projectId, revision: 1, tasks: [working, other] }))
  const subscribe = listener => boards.subscribe(project.id, listener)
  const read = () => boards.get(project.id).tasks
  function LiveBoard() {
    return <ProjectBoard project={project} tasks={useSyncExternalStore(subscribe, read)} boards={boards}
      crews={crews} agents={[]} work={[]} onEdit={() => {}} />
  }
  const change = (revision, fields, id = task.id) => act(async () => boards.handle({
    type: 'tasks/delta', version: 1, projectId: project.id, revision, added: [], removed: [],
    changed: [{ id, fields, unset: [] }],
  }))
  await boards.ensure(project.id)
  renderCount.mockClear()
  await act(async () => root.render(<LiveBoard />))
  expect(renderCount).toHaveBeenCalledTimes(4)
  renderCount.mockClear()
  renderActivity.mockClear()
  await change(2, { name: 'Changed request' })
  expect(host.textContent).toContain('Changed request')
  expect(renderActivity.mock.calls).toEqual([[task.id]])
  expect(renderCount).not.toHaveBeenCalled()
  renderActivity.mockClear()
  await change(3, { status: 'Review' })
  expect(renderActivity).not.toHaveBeenCalledWith(other.id)
  expect(renderCount.mock.calls).toEqual([[1], [1]])
  expect(host.querySelector('.board-col[data-status="In progress"] .board-count').textContent).toBe('1')
  expect(host.querySelector('.board-col[data-status="Review"] .board-count').textContent).toBe('1')

  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  renderCount.mockClear()
  await change(4, { dispatchState: 'queued' }, other.id)
  expect(host.querySelector('.board-col[data-status="In progress"] .compact-breakdown').textContent).toContain('1 queued')
  expect(renderCount).not.toHaveBeenCalled()
})

it('renders only the affected card and dialog for each progress event across three runs', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const tasks = ['one', 'two', 'three'].map(id => ({ ...task, id, name: id, status: 'In progress', agentId: 'a' }))
  let runs = tasks.map(({ id }) => ({ taskId: id, projectId: 'p', agentId: 'a', state: 'working', text: '' }))
  workStore.replace(runs)
  const profile = vi.fn()
  const renderBoard = next => root.render(
    <Profiler id="board" onRender={profile}>
      <ProjectBoard project={project} tasks={next} crews={crews} agents={[]} work={workStore.assignments} liveWork onEdit={() => {}} />
    </Profiler>
  )
  const render = next => act(async () => renderBoard(next))
  await render(tasks)
  renderActivity.mockClear()
  await render(tasks.map(task => ({ ...task, acceptance: 'Only shown in the dialog' })))
  expect(renderActivity).not.toHaveBeenCalled()
  await render(tasks.map(task => task.id === 'two' ? { ...task, name: 'Renamed' } : { ...task }))
  expect(renderActivity.mock.calls).toEqual([['two']])
  await act(async () => host.querySelector('.board-card-open').click())

  // A phase change updates both the task's subscription and the board's work snapshot.
  const renamed = tasks.map(task => task.id === 'two' ? { ...task, name: 'Renamed' } : task)
  runs = runs.map(run => run.taskId === 'two' ? { ...run, phase: 'checks', activity: 'Running tests' } : run)
  renderActivity.mockClear()
  await act(async () => {
    expect(workStore.replace(runs)).toBe(true)
    renderBoard(renamed)
  })
  expect(renderActivity.mock.calls).toEqual([['two']])
  expect(host.querySelectorAll('.board-card')[1].textContent).toContain('Running tests')

  // Twenty-five work snapshots at the producer's 400 ms interval.
  for (let tick = 0; tick < 25; tick++) {
    const index = tick % runs.length
    const taskId = runs[index].taskId
    const activity = `Progress ${tick}`
    runs = runs.map((run, offset) => offset === index ? { ...run, activity } : { ...run })
    renderActivity.mockClear()
    renderDialog.mockClear()
    profile.mockClear()
    await act(async () => expect(workStore.replace(runs)).toBe(false))
    expect(renderActivity.mock.calls).toEqual([[taskId]])
    expect(renderDialog.mock.calls).toEqual(index === 0 ? [[taskId]] : [])
    expect(profile).toHaveBeenCalledTimes(1)
    if (index === 0) expect(host.querySelector('[role="dialog"]').textContent).toContain(activity)
  }

  renderActivity.mockClear()
  await act(async () => workStore.replace(runs.map(run => ({ ...run }))))
  expect(renderActivity).not.toHaveBeenCalled()
  await act(async () => workStore.replace([]))
})

it('shows late queued notes on the Review card in full and compact views', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const noted = { ...task, status: 'Review', notes: [{ id: 'n', text: 'Keep the title', author: 'Person', at: 1, state: 'queued' }] }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[noted]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card').textContent).toContain('Note queued for the next run')
  expect(host.querySelector('[title="Keep the title"]')).not.toBeNull()
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task').textContent).toContain('Note queued for the next run')
})

it('shows shared merge check output on the full and compact board notices', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const blocked = { ...task, status: 'Review', ownerNode: 'other-computer', dispatchState: 'awaiting_merge',
    mergeRequest: { state: 'blocked', reason: 'checks: Tests', pr: 'https://github.com/a/b/pull/1', mergeCheckOutput: 'Merger assertion' } }
  await act(async () => root.render(<ProjectBoard project={{ ...project, merger: { nodeId: 'local', name: 'Merger' } }} tasks={[blocked]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card [title="Merger assertion"]').textContent).toContain('Merge blocked')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task [title="Merger assertion"]').textContent).toContain('Merge blocked')
})

it('updates a memoized Review card when a note is queued on the same task', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const review = { ...task, status: 'Review' }
  const onEdit = () => {}
  const render = task => act(async () => root.render(
    <ProjectBoard project={project} tasks={[task]} crews={crews} agents={[]} work={[]} onEdit={onEdit} />
  ))
  await render(review)
  expect(host.querySelector('.board-card').textContent).not.toContain('Note queued for the next run')
  await render({ ...review, notes: [{ id: 'n', text: 'Keep the title', author: 'Person', at: 1, state: 'queued' }] })
  expect(host.querySelector('.board-card').textContent).toContain('Note queued for the next run')
})

it('matches the board header and notices on work that still needs a person', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const now = Date.now()
  const tasks = [
    { ...task, id: 'waiting', name: 'Oldest task', status: 'Review', statusAt: now - 3 * 60 * 60_000 },
    { ...task, id: 'checks', status: 'Review', reviewNotice: 'Waiting for checks on TASK-88' },
    { ...task, id: 'failed', dispatchState: 'failed', statusAt: now },
    { ...task, id: 'done', status: 'Done', statusAt: now },
  ]
  const hold = { ...project, autoRun: true, reviewLimit: 2 }
  await act(async () => root.render(<ProjectBoard project={hold} tasks={tasks} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const button = host.querySelector('.project-head .needs-you')
  expect(button.textContent).toBe('2 need you · oldest 3 h · holding 1')
  expect(host.querySelector('.board-progress .done-today').textContent).toBe('+1 today')
  expect(tasks.filter(task => ['attention', 'stopped'].includes(compactTaskState(project, task, []).kind))).toHaveLength(2)
  expect(waitingNotice({ projectId: project.id, projectName: project.name, tasks, messages: [], self: 'local', hub: true }).count).toBe(2)
  await act(async () => button.click())
  expect(host.querySelector('[role="dialog"]').textContent).toBe('Oldest task')
})

it('shows an uncounted bell at zero and opens a standalone coordinator question', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let event
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: listener => { event = listener; return () => {} } }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => root.render(<ProjectBoard project={project} tasks={[]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.project-head .needs-you')).toBeNull()
  expect(host.querySelector('.project-notifications-button').textContent).toBe('')
  await act(async () => event({
    type: 'coordination', projectId: project.id,
    messages: [{ id: 'q', from: 'local', fromName: 'Sparky', to: 'person', kind: 'question', text: 'Which release should go first?', ts: Date.now() }],
  }))
  await act(async () => host.querySelector('.project-head .needs-you').click())
  expect(host.querySelector('dialog[aria-label="Coordinator question"]').textContent).toContain('Which release should go first?')
})

it('restores focus to the top-bar bell on Escape, outside click and task open', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const message = { id: 'q', taskId: task.id, from: 'local', fromName: 'Sparky', to: 'person', kind: 'question', text: 'Ready for approval', ts: Date.now() }
  window.perkos = { coordination: { get: async () => ({ messages: [message] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const props = { project, tasks: [task], crews, agents: [], work: [], onEdit: () => {}, desk: { sparky: null } }
  function BoardWithTopBar() {
    const [notificationsHost, setNotificationsHost] = useState(null)
    return <>
      <header className="topbar"><div ref={setNotificationsHost} /></header>
      <ProjectBoard {...props} notificationsHost={notificationsHost} />
    </>
  }
  await act(async () => root.render(<BoardWithTopBar />))
  const bell = host.querySelector('.topbar .project-notifications-button')
  const panel = host.querySelector('.project-notifications-panel')
  const tabs = host.querySelector('.desk-center-tabs')
  expect(tabs.nextElementSibling).toBe(host.querySelector('.board-builder-idle'))
  expect(host.querySelector('.board-area .sparky-notes')).toBeNull()
  expect(bell.textContent).toBe('1')
  expect(bell.getAttribute('aria-label')).toBe('1 item needs you')
  expect(panel.hidden).toBe(true)

  await act(async () => bell.click())
  expect(panel.hidden).toBe(false)
  expect(document.activeElement).toBe(panel)
  expect(panel.querySelector('.sparky-note-headline').textContent).toBe(message.text)
  await act(async () => panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(panel.hidden).toBe(true)
  expect(document.activeElement).toBe(bell)

  await act(async () => bell.click())
  await act(async () => tabs.querySelector('button').click())
  expect(panel.hidden).toBe(true)
  expect(document.activeElement).toBe(bell)

  await act(async () => bell.click())
  await act(async () => [...panel.querySelectorAll('button')].find(button => button.textContent === 'Open').click())
  expect(panel.hidden).toBe(true)
  expect(document.activeElement).toBe(bell)
  expect(host.querySelector('.board [role="dialog"]').textContent).toBe(task.name)
})

it('briefly highlights the bell only when the count grows with the panel closed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  try {
    const message = { from: 'local', fromName: 'Sparky', to: 'person', kind: 'question', text: 'Which release?', ts: Date.now() }
    let receive
    window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: listener => { receive = listener; return () => {} } }
    host = document.createElement('div'); document.body.append(host); root = createRoot(host)
    await act(async () => root.render(<ProjectBoard project={project} tasks={[]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
    const bell = host.querySelector('.project-notifications-button')
    const add = count => act(async () => receive({
      type: 'coordination', projectId: project.id, messages: Array.from({ length: count }, (_, id) => ({ ...message, id: String(id) })),
    }))
    expect(bell.dataset.highlight).toBeUndefined()
    await add(1)
    expect(bell.dataset.highlight).toBe('true')
    expect(bell.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.needs-you').textContent).toContain('1 need you')
    await act(async () => { vi.advanceTimersByTime(1500) })
    expect(bell.dataset.highlight).toBeUndefined()
    await act(async () => bell.click())
    await add(2)
    expect(bell.dataset.highlight).toBeUndefined()
    expect(bell.getAttribute('aria-label')).toBe('2 items need you')
    expect(host.querySelector('.needs-you').textContent).toContain('2 need you')
  } finally { vi.useRealTimers() }
})

it('opens the exact Home question and dismisses it without settling or changing work', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let load
  const done = vi.fn(), approve = vi.fn(), update = vi.fn(), action = vi.fn()
  window.perkos = {
    coordination: { get: () => new Promise(resolve => { load = resolve }), done, act: action },
    tasks: { approve, update }, onEvent: () => () => {},
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const onOpened = vi.fn()
  const show = version => act(async () => root.render(<ProjectBoard project={project} tasks={[task]} crews={crews} agents={[]} work={[]}
    open={{ taskIds: [], questionId: 'chosen', version }} onOpened={onOpened} onEdit={() => {}} />))
  await show(1)
  const modal = () => host.querySelector('dialog[aria-label="Coordinator question"]')
  const close = () => modal().querySelector('.dialog-actions button')
  const bell = host.querySelector('.project-notifications-button')
  const message = { from: 'linked-computer', to: 'person', kind: 'question', ts: Date.now(), taskId: task.id }
  expect(modal()).toBeNull()
  await act(async () => load({ messages: [
    { ...message, id: 'other', text: 'Which draft?' },
    { ...message, id: 'chosen', text: 'Which release?' },
  ] }))
  expect(modal().textContent).toContain('Which release?')
  expect(modal().textContent).not.toContain('Which draft?')
  expect(modal().open).toBe(true)
  expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(close())
  expect(onOpened).toHaveBeenCalledExactlyOnceWith(1)
  await act(async () => close().click())
  expect(modal()).toBeNull()
  expect(document.activeElement).toBe(bell)

  const opener = host.querySelector('.board-view-toggle')
  opener.focus()
  await show(2)
  const escape = new Event('cancel', { cancelable: true })
  await act(async () => modal().dispatchEvent(escape))
  expect(escape.defaultPrevented).toBe(true)
  expect(modal()).toBeNull()
  expect(document.activeElement).toBe(opener)

  await show(3)
  const question = modal()
  await act(async () => [...question.querySelectorAll('button')].find(button => button.textContent === 'Open').click())
  expect(question.open).toBe(false)
  expect(modal()).toBeNull()
  expect(host.querySelector('[role="dialog"]').textContent).toBe(task.name)
  for (const mutation of [done, approve, update, action]) expect(mutation).not.toHaveBeenCalled()
})

it('shows column pace only with enough samples and refreshes when a task reaches Done', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const min = 60_000
  const now = Date.now()
  const working = { ...task, id: 'work', name: 'Queued task to reassign', status: 'In progress', dispatchState: 'queued', statusAt: now - 31 * min }
  const reviewing = { ...task, id: 'review', status: 'Review', statusAt: now - 170 * min }
  let samples = 4
  const get = vi.fn(async range => ({
    ...range, nodeId: 'local', projects: [project], agents: [], reviews: [], tasks: [],
    steps: Array.from({ length: samples }, (_, i) => [
      { step: 'task.run_finished', taskId: String(i), projectId: project.id, at: now - 60 * min, ms: 8 * min },
      { step: 'task.finished', taskId: String(i), projectId: project.id, at: now - 60 * min },
      { step: 'task.done', taskId: String(i), projectId: project.id, at: now - 6 * min },
    ]).flat(),
  }))
  window.perkos = { stats: { get }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const completing = { ...task, id: 'completing', status: 'Review' }
  const linkedCrews = [...crews, { nodeId: 'peer', short: 'Mac mini', local: false, offline: false, agents: [] }]
  const render = async done => act(async () => root.render(<ProjectBoard project={project} tasks={[working, reviewing, { ...completing, ...(done ? { status: 'Done' } : {}) }]} crews={linkedCrews} agents={[]} work={[]} onEdit={() => {}} />))
  const head = status => host.querySelector(`[data-status="${status}"] header`).textContent
  await render(false)
  expect(head('In progress')).toBe('In progress 1')
  expect(head('Review')).toBe('Review 2')
  expect(host.querySelector('.board-slow')).toBeNull()
  expect(get).toHaveBeenCalledTimes(1)
  const [{ from, to, projectId }] = get.mock.calls[0]
  expect(to - from).toBe(7 * 86_400_000)
  expect(projectId).toBe(project.id)
  samples = 5
  await render(false)
  expect(get).toHaveBeenCalledTimes(1)
  await render(true)
  expect(get).toHaveBeenCalledTimes(2)
  expect(head('In progress')).toBe('In progress 1 · typical 8 min')
  expect(head('Review')).toBe('Review 1 · typical 54 min')
  const slowReview = () => host.querySelector('[data-status="Review"] .board-slow').textContent
  expect(slowReview()).toBe('Still for 2 h 50 min')
  expect(host.querySelector('[data-status="In progress"] .board-slow').textContent).toBe('Still for 31 min')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(slowReview()).toBe('In Review 2 h 50 min, typical 54 min')
  expect(get).toHaveBeenCalledTimes(2)
  await act(async () => host.querySelector('button.column-progress').click())
  const panel = host.querySelector('.column-progress-details[role="dialog"]')
  expect(panel.textContent).toContain(working.name)
  const oldest = [...panel.querySelectorAll('button')].find(button => button.textContent === 'Open the oldest')
  await act(async () => oldest.click())
  expect(host.querySelector('[role="dialog"]').textContent).toContain(working.name)
})

it('shows the move reason on full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const rebalanceNotice = 'Moved from Opus on Studio: Opus was busy'
  await act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...task, rebalanceNotice }]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.querySelector('.board-card').textContent).toContain(rebalanceNotice)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task').textContent).toContain(rebalanceNotice)
})

it.each([
  'Waits: every builder slot is taken (3 of 3 working)',
  'Mac mini has no checked folder for this project. Choose it in the project’s Folders.',
])('shows and clears the Backlog wait on full and compact cards (%s)', async notice => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const render = waitNotice => act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...task, waitNotice }]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  await render()
  await render(notice)
  expect(host.querySelector('.board-card-waits').textContent).toBe(notice)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task .board-card-waits').textContent).toBe(notice)
  await render()
  expect(host.querySelector('.board-compact-task .board-card-waits')).toBeNull()
})


it('shows and clears the pin beside the agent in full and compact cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const assigned = { ...task, ownerNode: 'local', agentId: 'a', pin: { nodeId: 'local', agentId: 'a' } }
  const render = value => root.render(<ProjectBoard project={project} tasks={[value]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />)
  await act(async () => render(assigned))
  expect(host.querySelector('.board-card').textContent).toContain('Pinned')
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task').textContent).toContain('Pinned')
  await act(async () => render({ ...assigned, pin: undefined }))
  expect(host.querySelector('.board-compact-task').textContent).not.toContain('Pinned')
})

it('updates the details when a linked agent starts or finishes work', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listeners = new Set()
  const run = { agentId: 'peer-agent' }
  const call = vi.fn(async () => [run])
  window.perkos = {
    nodes: { call },
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const linkedCrews = [...crews, {
    nodeId: 'peer', short: 'Mac mini', local: false, offline: false,
    agents: [{ id: run.agentId, runtime: 'codex' }], runtimes: [{ id: 'codex', state: 'ready' }],
  }]
  const queued = { ...task, status: 'In progress', dispatchState: 'queued' }
  await act(async () => root.render(<ProjectBoard project={project} tasks={[queued]} crews={linkedCrews} agents={[]} work={[]} onEdit={() => {}} />))
  await act(async () => host.querySelector('button.column-progress').click())
  const line = () => [...host.querySelectorAll('.column-progress-details h3')]
    .find(heading => heading.textContent === 'Mac mini').nextElementSibling.textContent
  expect(call).toHaveBeenCalledWith('peer', 'tasks.work')
  expect(line()).toBe('0 free agents')
  const update = async work => act(async () => {
    for (const listener of listeners) listener({ type: 'node/event', nodeId: 'peer', event: { type: 'work', work } })
  })
  await update([])
  expect(line()).toBe('1 free agent')
  await update([run])
  expect(line()).toBe('0 free agents')
  expect(call).toHaveBeenCalledTimes(1)
})

it('shows the zero-slot notice and offers a move in both board layouts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const waiting = { ...task, ownerNode: 'local', status: 'In progress', dispatchState: 'queued' }
  const move = { ownerNode: 'mini', ownerName: 'Mac mini', agentId: 'b', agentName: 'Builder' }
  const moveWaitingBuild = vi.fn().mockResolvedValue(undefined)
  window.perkos = {
    tasks: {
      buildWaits: async () => ({ [waiting.id]: { ownerNode: waiting.ownerNode, notice: 'Mac Studio has no build slots available because it is short of memory.', move } }),
      moveWaitingBuild,
    },
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => () => {},
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => root.render(<ProjectBoard project={project} tasks={[waiting]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  for (const card of ['.board-card', '.board-compact-task']) {
    if (card === '.board-compact-task') await act(async () => host.querySelector('[aria-label="Compact view"]').click())
    const tile = host.querySelector(card)
    expect(tile.textContent).toContain('Mac Studio has no build slots available because it is short of memory.')
    const offer = [...tile.querySelectorAll('button')].find(button => button.textContent.trim() === 'Move to Builder on Mac mini')
    expect(offer).toBeDefined()
    await act(async () => offer.click())
    expect(moveWaitingBuild).toHaveBeenLastCalledWith(waiting.id, 'mini', 'b')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  }
})

it('keeps a build with an unmet prerequisite out of the ready state', () => {
  const waiting = { ...task, dispatchState: 'prerequisite_wait', waitNotice: 'The builder does not have access.' }
  expect(compactTaskState(project, waiting, crews)).toEqual({ kind: 'waiting', label: 'Waiting for a prerequisite' })
})

it('shows a moved build’s destination wait in both board layouts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const render = async patch => act(async () => root.render(<ProjectBoard project={project}
    tasks={[{ ...task, ownerNode: 'mini', status: 'In progress', ...patch }]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  for (const card of ['.board-card', '.board-compact-task']) {
    await render({ dispatchState: 'after_update' })
    if (card === '.board-compact-task') await act(async () => host.querySelector('[aria-label="Compact view"]').click())
    expect(host.querySelector(card).textContent).toContain('Starts after the update')
    for (const waitNotice of ['Paused by the emergency stop.', 'Waits for a free builder slot on this computer.',
      'Mac mini has no folder for this project yet. Choose it in the project’s Folders.']) {
      await render({ dispatchState: 'queued', waitNotice })
      expect(host.querySelector(card).textContent).toContain(waitNotice)
    }
  }
})

it.each([
  ['merging', 'Waiting for the project merge turn for 45s (held by TASK-343 for 2m 8s).'],
  ['retry', 'The project merge turn did not open within 5 minutes, so the merge will try again after 2 minutes.'],
  ['retry', 'Merge checks on Omarchy exceeded the project merge turn limit after 3m 10s. The merge will try again.'],
  ['blocked', 'Merge checks take longer than the project allows on Mac mini. The last try ran for 15m 0s. Raise the check time in Project settings or move the task to another computer.'],
])('shows the %s turn notice on full and compact cards', async (state, reason) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const merging = { ...project, merger: { nodeId: 'merger', name: 'Merger' } }
  const waiting = { ...task, status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person',
    mergeRequest: { id: 'turn', pr: 'https://github.com/a/b/pull/1', state, reason, summary: '' } }
  await act(async () => root.render(<ProjectBoard project={merging} tasks={[waiting]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const status = state === 'blocked' ? 'Merge blocked:' + reason : reason
  expect(host.querySelector('.merge-approval [role="status"]').textContent).toBe(status)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.querySelector('.board-compact-task [role="status"]').textContent).toBe(status)
  // The old merge card may still be present until all send-back fields sync.
  const returned = { ...waiting, status: 'In progress', dispatchState: 'queued', approvalBy: undefined }
  await act(async () => root.render(<ProjectBoard project={merging} tasks={[returned]} crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  expect(host.textContent).not.toContain(reason)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect(host.textContent).not.toContain(reason)
})

it('shows the current turn holder in the header and on waiting cards until it expires', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  const now = Date.now()
  const holder = { ...task, id: 'holding', code: 'TASK-596', status: 'Review', dispatchState: 'awaiting_merge',
    mergeTurn: { startedAt: now - 120_000, expiresAt: now + 120_000, computer: 'Workshop' } }
  const waiting = { ...task, id: 'waiting', name: 'Waiting task', status: 'Review', dispatchState: 'awaiting_merge',
    reviewNotice: 'Waiting for checks on OTHER' }
  const render = turn => act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...holder, mergeTurn: turn }, waiting]}
    crews={crews} agents={[]} work={[]} onEdit={() => {}} />))
  const notice = 'Merge turn held by TASK-596 for 2 min'
  await render(holder.mergeTurn)
  const status = [...host.querySelectorAll('header [role="status"]')].find(node => node.textContent === notice)
  expect(status.title).toContain('on Workshop')
  expect([...host.querySelectorAll('.board-card')].find(node => node.textContent.includes(waiting.name)).textContent).toContain(notice)
  await act(async () => host.querySelector('[aria-label="Compact view"]').click())
  expect([...host.querySelectorAll('.board-compact-task')].find(node => node.textContent.includes(waiting.name)).textContent).toContain(notice)
  await render({ ...holder.mergeTurn, expiresAt: now - 1 })
  expect(host.textContent).not.toContain(notice)
})

it('shows one project merge-stall item in Needs you and removes it when it clears', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const text = '2 approved tasks have been waiting for the merge turn. TASK-343 holds the merge turn.'
  const render = mergeStall => act(async () => root.render(<ProjectBoard project={project} tasks={[]} crews={crews}
    agents={[]} work={[]} onEdit={() => {}} mergeStall={mergeStall} />))

  await render({ text, since: 0, at: 31 * 60_000 })
  const bell = host.querySelector('[aria-label="1 item needs you"]')
  expect(bell).not.toBeNull()
  await act(async () => bell.click())
  expect(host.querySelector('[aria-label="Merge turn stalled"]').textContent).toContain(text)
  await render(undefined)
  expect(host.querySelector('[aria-label="Merge turn stalled"]')).toBeNull()
  expect(host.querySelector('[aria-label="Notifications"]')).not.toBeNull()
})
