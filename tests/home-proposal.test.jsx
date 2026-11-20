// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeView } from '../src/renderer/src/home/HomeView'
import { OnDevice } from '../src/renderer/src/remote/device'

// The conversation as text, with the row of buttons Home puts above the box.
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ history, live, above, onSend, onSpokenSend, card }) => <div><pre data-history>{history.map(message => message.content).join('\n---\n')}</pre><pre data-live>{live?.text ?? ''}</pre>{history.map((message, index) => <React.Fragment key={index}>{card?.(message)}</React.Fragment>)}{above}
  {onSpokenSend && ['', 'yes', 'no', 'maybe'].map(text => <button type="button" data-spoken={text} key={text} onClick={() => onSpokenSend(text, history.at(-1)?.id)} />)}
  <button type="button" data-say onClick={() => onSend('Hello')}>Say</button></div> }))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => null, categoryHue: () => 0 }))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const sparky = { id: 'sparky', name: 'Sparky', role: '', avatar: 'sparky', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
const summary = { chats: [], review: [], agents: [], graph: { nodes: [], links: [] }, projects: [{ projectId: 'p1', orgId: 'o1', name: 'Cafe site', total: 4, done: 2, review: 0, working: 0, agentIds: [], at: 1 }] }
const said = (content) => [{ role: 'user', content: 'What next?', at: 1 }, { role: 'assistant', content, at: 2 }]

let root
let container
let opened
let started
let sent
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  opened = vi.fn(); started = vi.fn(); sent = vi.fn()
  window.localStorage.clear()
  window.perkos = { desks: { list: async () => [{ id: 'development', version: 1, tier: 'public', name: 'Development', description: 'Build software.', seats: 3 }] }, knowledge: { scopes: async () => [] }, onEvent: () => () => {} }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

async function home(history, live, more = {}) {
  await act(async () => { root.render(<OnDevice.Provider value={more.onDevice === true}><HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={'summary' in more ? more.summary : summary} firstDay={more.firstDay === true} bots={[sparky]} orgs={[{ id: 'o1', name: 'Cafe' }]} runtimes={[]} lacksModel={more.lacksModel} history={history} live={live} notice={more.notice} onOpenChat={() => {}} onOpenProject={opened} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={sent} onNewProject={more.onNewProject ?? (() => {})} onNewAgent={more.onNewAgent ?? (() => {})} onStartDesk={started} /></OnDevice.Provider>) })
  await act(async () => {})
}
/** Home with the talk open, as it is once the person said or opened something. */
async function talk(history, live, more) {
  await home(history, live, more)
  await act(async () => { container.querySelector('.home-start[data-opens]')?.click() })
}
const alone = () => container.querySelector('main').dataset.alone
const buttons = () => [...container.querySelectorAll('.home-start')].map(each => each.textContent)

it('shows the dashboard beside Sparky and opens the talk with the first word', async () => {
  await home(said('It is two tasks from done.\nACTION: open Cafe site'))
  expect(container.querySelector('.home-dashboard').nextElementSibling.className).toBe('home-sparky')
  expect(alone()).toBe('true')
  expect(container.querySelector('[data-history]').textContent).toBe('')
  expect(container.querySelector('.home-map')).toBeNull()
  // The dashboard keeps the knowledge panel folded until opened.
  expect(container.querySelector('.home-map-rail button').getAttribute('aria-label')).toBe('Show the knowledge graph and notes')
  expect(container.querySelector('main').dataset.knowledge).toBe('closed')
  expect(buttons()).toEqual(['Start a new project', 'What needs me today?', 'What can you do?', 'Our conversation', 'Map and notes'])
  expect(container.querySelector('.home-card:has([aria-label="Maximize Projects"]) p').textContent).toBe('1 recent project')
  await act(async () => { container.querySelector('.home-card [data-home-quick]').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1', 'o1')

  await act(async () => { container.querySelector('[data-say]').click() })
  expect(sent).toHaveBeenCalledExactlyOnceWith('Hello')
  expect(alone()).toBe('false')
  expect(container.querySelector('[data-history]').textContent).toContain('It is two tasks from done.')
  // Opening and folding knowledge preserves the conversation and records the choice.
  expect(container.querySelector('.home-map')).toBeNull()
  expect(container.querySelector('main').dataset.knowledge).toBe('closed')
  await act(async () => { container.querySelector('.home-map-rail button').click() })
  expect(container.querySelector('.home-map')).not.toBeNull()
  expect(container.querySelector('main').dataset.knowledge).toBe('open')
  expect(window.localStorage.getItem('perkos.home.knowledge')).toBe('1')
  await act(async () => { container.querySelector('.home-map-fold').click() })
  expect(container.querySelector('.home-map')).toBeNull()
  expect(window.localStorage.getItem('perkos.home.knowledge')).toBe('0')
})

it('arrives with the knowledge side as the person left it, and keeps a narrow window to one column', async () => {
  window.localStorage.setItem('perkos.home.knowledge', '1')
  await home(said('Hello.'))
  // Left open: it is open beside Sparky, who is still alone, and nothing offers to open it again.
  expect(alone()).toBe('true')
  expect(container.querySelector('main').dataset.knowledge).toBe('open')
  expect(container.querySelector('.home-map')).not.toBeNull()
  expect(container.querySelector('.home-map-rail')).toBeNull()
  expect(buttons()).not.toContain('Map and notes')
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/@media \(max-width: 720px\) \{\s*\.stage\.home \{ grid-template-columns: minmax\(0, 1fr\); overflow-y: auto;/)
})

it('opens on a press, and whenever an answer is on its way', async () => {
  await home([])
  // Nothing was said before: there is no conversation to offer.
  expect(buttons()).toEqual(['Start a new project', 'What needs me today?', 'What can you do?', 'Map and notes'])
  // The knowledge side opens beside Sparky, by its own button or by name, and he stays alone; it folds again from its corner.
  await act(async () => { container.querySelector('.home-map-rail button').click() })
  expect(alone()).toBe('true')
  expect(container.querySelector('.home-map')).not.toBeNull()
  expect(container.querySelector('.home-map-rail')).toBeNull()
  expect(buttons()).toEqual(['Start a new project', 'What needs me today?', 'What can you do?'])
  await act(async () => { container.querySelector('.home-map-fold').click() })
  expect(container.querySelector('.home-map')).toBeNull()
  await act(async () => { container.querySelector('.home-start[data-opens="map"]').click() })
  expect(alone()).toBe('true')
  expect(container.querySelector('.home-map')).not.toBeNull()
  // The first word opens the talk, and the knowledge side stays as the person left it.
  await act(async () => { container.querySelector('[data-say]').click() })
  expect(alone()).toBe('false')
  expect(container.querySelector('.home-map')).not.toBeNull()

  act(() => root.unmount()); root = createRoot(container)
  await home([], { chatId: 'sparky', turnId: 't', source: 'fake', text: 'On it.', tools: [], approvals: [] })
  expect(alone()).toBe('false')
  expect(container.querySelector('pre[data-live]').textContent).toBe('On it.')
})

it('turns what Sparky proposed into a button, and does nothing until it is pressed', async () => {
  await talk(said('It is two tasks from done.\nACTION: open Cafe site'))
  // The person reads the answer, never the line.
  expect(container.querySelector('[data-history]').textContent).toBe('What next?\n---\nIt is two tasks from done.')
  expect(buttons()[0]).toBe('Open Cafe site')
  expect(opened).not.toHaveBeenCalled()
  await act(async () => { container.querySelector('.home-start[data-proposed]').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1', 'o1')
})

it.each([['yes', true], ['no', false], ['maybe', false]])('uses the Home card’s voice reply %s once', async (reply, accepted) => {
  const decideProposal = vi.fn(async () => {})
  window.perkos.home = { decideProposal }
  const history = [
    { role: 'user', content: 'Add a menu', at: 1 },
    { id: 'proposal', role: 'assistant', content: 'Create Menu in Cafe site.', at: 2,
      card: { kind: 'proposal', intro: '', rows: [{ label: 'Cafe site · Create Menu', details: [] }], available: true } },
  ]
  await talk(history)
  expect(container.querySelector('.sparky-card').textContent).toContain('Cafe site · Create Menu')
  await act(async () => { container.querySelector('[data-spoken=""]').click() })
  expect(decideProposal).not.toHaveBeenCalled()
  expect(container.querySelector('.sparky-proposal-buttons button').textContent).toBe('Do it')
  await act(async () => { container.querySelector('[data-spoken="' + reply + '"]').click() })
  expect(decideProposal).toHaveBeenCalledExactlyOnceWith('proposal', accepted, 'voice')
  expect(container.querySelector('.sparky-proposal-buttons')).toBeNull()
  await act(async () => { container.querySelector('[data-spoken="' + reply + '"]').click() })
  expect(decideProposal).toHaveBeenCalledOnce()
})

it('starts a desk with the name and goal that were talked through', async () => {
  await talk(said('Let us set it up.\nACTION: start Development | Table booking | Guests can book a table online.'))
  expect(buttons()[0]).toBe('Start Table booking on a Development desk')
  await act(async () => { container.querySelector('.home-start[data-proposed]').click() })
  expect(started).toHaveBeenCalledExactlyOnceWith('development', { name: 'Table booking', goal: 'Guests can book a table online' })
  expect(opened).not.toHaveBeenCalled()
})

it('offers nothing for a project or a desk this computer does not have, or while the answer is still arriving', async () => {
  await talk(said('Sure.\nACTION: open Payroll'))
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
  expect(container.querySelector('[data-history]').textContent).toBe('What next?\n---\nSure.')
  expect(buttons()[0]).toBe('Start a new project')

  await talk(said('Sure.\nACTION: start Trading | Fund | Get rich'))
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()

  // Still arriving: no button from the answer before it, and the half written line stays out of sight.
  await talk(said('It is two tasks from done.\nACTION: open Cafe site'), { chatId: 'sparky', turnId: 't', source: 'fake', text: 'Opening it.\nACTION: op', tools: [], approvals: [] })
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
  expect(container.querySelector('pre[data-live]').textContent).toBe('Opening it.')

  // The person spoke last: an older proposal is not offered again.
  await talk([...said('Here.\nACTION: open Cafe site'), { role: 'user', content: 'Wait, not yet.', at: 3 }])
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
})

it('says what went wrong in the talk while Sparky is alone, where the talk is out of sight', async () => {
  await home(said('Hello.'), undefined, { notice: 'Sparky could not answer: the model is not running.' })
  expect(container.querySelector('main').dataset.alone).toBe('true')
  expect(container.querySelector('.home-sparky > .notice[role="alert"]').textContent).toBe('Sparky could not answer: the model is not running.')
})

it('offers nothing from an answer that was cut short, and no desk on a paired phone or browser', async () => {
  // Stopped inside its last line: "Cafe" is another project than the one he was naming.
  const more = { ...summary, projects: [...summary.projects, { ...summary.projects[0], projectId: 'p2', name: 'Cafe' }] }
  await act(async () => { root.render(<HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={more} bots={[sparky]} orgs={[{ id: 'o1', name: 'Cafe' }]} runtimes={[]} history={[{ role: 'user', content: 'Open it', at: 1 }, { role: 'assistant', content: 'Opening it.\nACTION: open Cafe', partial: true, at: 2 }]} live={undefined} notice={undefined} onOpenChat={() => {}} onOpenProject={opened} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={sent} onNewProject={() => {}} onStartDesk={started} />) })
  await act(async () => { container.querySelector('.home-start[data-opens]').click() })
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()

  act(() => root.unmount()); root = createRoot(container)
  // A desk asks for a folder on the computer and makes agents: it starts there. Opening a project works anywhere.
  await talk(said('Let us set it up.\nACTION: start Development | Table booking | Guests can book a table online.'), undefined, { onDevice: true })
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
  // He said a button would follow: the page says where the desk can start.
  expect(container.querySelector('.home-start-note').textContent).toBe('A desk starts in PerkOS Runtime on the computer itself.')
  await talk(said('Here.\nACTION: open Cafe site'), undefined, { onDevice: true })
  expect(container.querySelector('.home-start-note')).toBeNull()
  expect(buttons()[0]).toBe('Open Cafe site')
})

it('says when Sparky has no model yet: how far it is, or the way to give him one', async () => {
  await home([], undefined)
  expect(container.querySelector('.home-model')).toBeNull()
  // His model is on its way.
  await home([], undefined, { lacksModel: { getting: { label: 'Qwen3.5 4B', percent: 42 }, onChoose: () => {} } })
  expect(container.querySelector('.home-model').getAttribute('role')).toBe('status')
  expect(container.querySelector('.home-model').textContent).toBe('Getting my model ready: 42%. I will answer as soon as it is here.')
  // The number is on screen and is not read out at every step.
  expect(container.querySelector('.home-model [aria-hidden="true"]').textContent).toBe(': 42%')
  // He waits for his subscription, with the way to choose another one press away: a plan's limit can last long.
  await home([], undefined, { lacksModel: { waiting: 'Claude Code', onChoose: () => {} } })
  expect(container.querySelector('.home-model').textContent).toBe('I am waiting for Claude Code. Choose how I think')
  // Nothing is on its way: one press opens the choice.
  const choose = vi.fn()
  await home([], undefined, { lacksModel: { onChoose: choose } })
  expect(container.querySelector('.home-model').textContent).toBe('I have no model to think with yet. Choose how I think')
  await act(async () => { container.querySelector('.home-model button').click() })
  expect(choose).toHaveBeenCalledOnce()
  // On a paired phone or browser it is said, with no button: it is chosen at the computer.
  await home([], undefined, { onDevice: true, lacksModel: {} })
  expect(container.querySelector('.home-model').textContent).toBe('I have no model to think with yet. How I think is chosen at the computer itself.')
  expect(container.querySelector('.home-model button')).toBeNull()
})

it('offers the first day its own starts until there is a project', async () => {
  const empty = { ...summary, projects: [] }
  const question = () => container.querySelector('.home-sparky-head p').textContent
  const project = vi.fn(); const agent = vi.fn()
  await home([], undefined, { summary: empty, firstDay: true, onNewProject: project, onNewAgent: agent })
  expect(question()).toBe('What should we work on first?')
  // "What needs me today?" has nothing to say before any work exists: an agent can be made instead.
  expect(buttons()).toEqual(['Start a project', 'Add an agent', 'What can you do?', 'Map and notes'])
  expect(container.querySelector('.home-start[data-primary="true"]').textContent).toBe('Start a project')
  await act(async () => { container.querySelectorAll('.home-start')[0].click() })
  expect(project).toHaveBeenCalledOnce()
  await act(async () => { container.querySelectorAll('.home-start')[1].click() })
  expect(agent).toHaveBeenCalledOnce()
  expect(sent).not.toHaveBeenCalled()
  await act(async () => { container.querySelectorAll('.home-start')[2].click() })
  expect(sent).toHaveBeenCalledExactlyOnceWith('What can you and the team do for me?')

  // Agents are made at a computer: a paired phone or browser is offered the other two.
  act(() => root.unmount()); root = createRoot(container)
  await home([], undefined, { summary: empty, firstDay: true, onDevice: true })
  expect(buttons().slice(0, 2)).toEqual(['Start a project', 'What can you do?'])
  expect(buttons()).not.toContain('Add an agent')

  // The app says which day it is, and Home does not wait for what there is to pick up to show its starts: they
  // are the same before and after it arrives, so nothing changes under the pointer.
  for (const firstDay of [true, false]) {
    act(() => root.unmount()); root = createRoot(container)
    await home([], undefined, { summary: undefined, firstDay })
    const before = [question(), ...buttons()]
    await home([], undefined, { summary: firstDay ? empty : summary, firstDay })
    expect([question(), ...buttons()]).toEqual(before)
    expect(before.slice(0, 3)).toEqual(firstDay ? ['What should we work on first?', 'Start a project', 'Add an agent'] : ['What should we work on?', 'Start a new project', 'What needs me today?'])
  }
  // A summary with no project of this computer is not a first day by itself: the work may be on a linked computer.
  act(() => root.unmount()); root = createRoot(container)
  await home([], undefined, { summary: empty })
  expect(buttons().slice(0, 3)).toEqual(['Start a new project', 'What needs me today?', 'What can you do?'])
})


it('always shows Needs you and project rings, and switches cards with the selected project', async () => {
  const baseline = summary.projects[0]
  const development = {
    components: ['flow', 'problems', 'load', 'open-tasks-by-computer', 'pull-requests', 'merges'],
    flow: {
      Backlog: [{ id: 't1', name: 'Plan the landing page' }],
      'In progress': [{ id: 't2', name: 'Build the menu' }, { id: 't3', name: 'Add the footer' }],
      Review: [{ id: 't4', name: 'Check the layout' }],
      Done: [],
    },
    repository: true,
    problems: { failed: 1, sentBack: 0, mergeBlocked: 1 },
    pullRequests: 1,
    merges: 2,
  }
  const projects = [
    { ...baseline, name: 'Development', home: development },
    { ...baseline, projectId: 'p2', name: 'Research', home: { ...development, flow: undefined, components: ['flow', 'open-tasks'] } },
    { ...baseline, projectId: 'p3', name: 'Folder only', home: { ...development, repository: false } },
    { ...baseline, projectId: 'p4', name: 'No desk' },
  ]
  const review = projects.map((project, index) => ({
    projectId: project.projectId, orgId: project.orgId, name: project.name + ' task',
    taskId: 't' + index, since: index, reason: 'Ready for your review', action: 'open',
  }))
  const computers = [
    { id: 'here', name: 'Laptop', builderSlots: { used: 1, allowed: 3 }, agents: [{ id: 'builder', name: 'Builder', activity: 'building', task: { code: 'TASK-1', name: 'Ship bars' } }] },
    { id: 'peer', name: 'Studio', builderSlots: { used: 0, allowed: 2 }, agents: [] },
    { id: 'off', name: 'Mini', reason: 'Link closed', builderSlots: { used: null, allowed: null }, agents: [] },
    { id: 'desk', name: 'Desktop', builderSlots: { used: 0, allowed: 2 }, agents: [] },
    { id: 'server', name: 'Server', builderSlots: { used: 0, allowed: 2 }, agents: [] },
  ]
  const workload = vi.fn(async () => ({
    computers,
    load: { labels: computers.map(computer => computer.name), series: [
      { label: '1 minute', values: [120, 30, null, 0, 0] },
      { label: '5 minutes', values: [80, 0, null, 0, 0] },
      { label: '15 minutes', values: [60, 40, null, 0, 0] },
    ] },
    tasks: [{ computerId: 'off', byColumn: { Backlog: 2 } }],
    openTasks: { title: 'Open tasks by computer', kind: 'pie', slices: [
      { label: 'Laptop', value: 1, percent: 20 },
      { label: 'Studio', value: 0, percent: 0 },
      { label: 'Mini', value: 2, percent: 40 },
      { label: 'Desktop', value: 1, percent: 20 },
      { label: 'Server', value: 1, percent: 20 },
    ] },
    openTaskGroups: [
      { computerId: 'here', name: 'Laptop', tasks: [{ id: 't2', code: 'TASK-2', name: 'Build the menu', status: 'In progress' }] },
      { computerId: 'peer', name: 'Studio', tasks: [] },
      { computerId: 'off', name: 'Mini', tasks: [
        { id: 't1', name: 'Plan the landing page', status: 'Backlog' },
        { id: 't5', name: 'Plan offline work', status: 'Backlog' },
      ] },
      { computerId: 'desk', name: 'Desktop', tasks: [{ id: 't6', name: 'Check the docs', status: 'Review' }] },
      { computerId: 'server', name: 'Server', tasks: [{ id: 't7', name: 'Update the docs', status: 'Backlog' }] },
    ],
  }))
  window.perkos.home = { workload }
  await home([], undefined, { summary: { ...summary, projects, review } })
  const cards = () => [...container.querySelectorAll('.home-chart-grid > section')].map(card => card.querySelector('h2, h3').textContent)
  const rings = () => [...container.querySelectorAll('[aria-label="Project rings"] button')]
  const always = () => {
    const card = container.querySelector('.home-card:has([aria-label="Maximize Needs you"])')
    expect(card.querySelector('h2').textContent).toBe('Needs you')
    expect([...card.querySelectorAll('.needs-you-items li')].map(row =>
      [...row.children].map(child => [child.tagName, child.textContent]),
    )).toEqual(
      rings().length === 0 ? [] : review.map(item => [
        ['P', '“' + item.name + '” needs your attention.'],
        ['BUTTON', 'Open task'],
      ]),
    )
    expect(container.querySelector('[aria-label="Project rings"]')).not.toBeNull()
  }

  always()
  expect(cards()).toEqual(['Development flow', 'Problems', 'Load per core', 'Open tasks by computer', 'Pull requests', 'Merges'])
  const flow = container.querySelector('.home-chart-grid > section')
  expect([...flow.querySelectorAll('.home-chart-legend li')].map(row => [row.querySelector('span').textContent, row.querySelector('b').textContent])).toEqual([
    ['Waiting to start', '1'], ['Building', '2'], ['Reviewed and checked', '1'], ['Done', '0'],
  ])
  expect(flow.textContent).not.toContain('Build the menu')
  await act(async () => { flow.querySelector('[data-home-quick]').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1', 'o1')
  opened.mockClear()
  const dialogPrototype = HTMLDialogElement.prototype
  const originalShowModal = dialogPrototype.showModal
  const originalClose = dialogPrototype.close
  dialogPrototype.showModal = function () { this.open = true }
  dialogPrototype.close = function () {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
  try {
    await act(async () => { flow.querySelector('[aria-label="Maximize Development flow"]').click() })
    const groups = [...flow.querySelectorAll('dialog section')].map(group => [
      group.querySelector('h3').textContent,
      [...group.querySelectorAll('li, p')].map(item => item.textContent),
    ])
    expect(groups).toEqual([
      ['Waiting to start', ['Plan the landing page']], ['Building', ['Build the menu', 'Add the footer']],
      ['Reviewed and checked', ['Check the layout']], ['Done', ['No tasks']],
    ])
    await act(async () => { flow.querySelector('dialog').dispatchEvent(new Event('close')) })
    expect(workload).toHaveBeenCalledExactlyOnceWith('p1')
    const pie = container.querySelector('.home-card:has([aria-label="Maximize Open tasks by computer"])')
    const pieHeading = pie.querySelector('h2')
    expect(pie.getAttribute('aria-labelledby')).toBe(pieHeading.id)
    expect(pieHeading.nextElementSibling.textContent).toBe('5 open tasks')
    expect([...pie.querySelectorAll('.home-card-actions button')].map(button => button.textContent)).toEqual([
      'Refresh workload', 'Maximize',
    ])
    expect([...pie.querySelectorAll('.home-chart-legend li')].map(row => row.textContent)).toEqual([
      'Laptop1 (20%)', 'Studio0 (0%)', 'Mini2 (40%)', 'Desktop1 (20%)', 'Server1 (20%)',
    ])
    expect(pie.querySelector('.home-circle').getAttribute('style')).toContain(
      'conic-gradient(var(--chart-1) 0% 20%, var(--chart-2) 20% 60%, var(--chart-3) 60% 80%, var(--chart-2) 80% 100%)',
    )
    expect(pie.textContent).not.toContain('Plan offline work')
    await act(async () => { pie.querySelector('[aria-label="Maximize Open tasks by computer"]').click() })
    expect([...pie.querySelectorAll('dialog section')].map(group => [
      group.querySelector('h3').textContent,
      [...group.querySelectorAll('li, p')].map(task => task.textContent),
    ])).toEqual([
      ['Laptop', ['TASK-2 Build the menu · In progress']], ['Studio', ['No open tasks']],
      ['Mini', ['Plan the landing page · Backlog', 'Plan offline work · Backlog']],
      ['Desktop', ['Check the docs · Review']], ['Server', ['Update the docs · Backlog']],
    ])
    await act(async () => { pie.querySelector('dialog header button').click() })
    expect(pie.querySelector('dialog')).toBeNull()
    const rows = [...container.querySelectorAll('.home-load li')]
    expect(rows.map(row => row.textContent)).toEqual(['Laptop120%', 'Studio30%', 'MiniUnavailable', 'Desktop0%', 'Server0%'])
    expect(rows.map(row => row.querySelector('i')?.style.getPropertyValue('--load'))).toEqual(['100%', '25%', undefined, '0%', '0%'])
    expect(container.textContent).not.toContain('Ship bars')
    await act(async () => { container.querySelector('.home-load-preview ~ .home-card-actions [data-home-quick]').click() })
    expect(workload).toHaveBeenCalledTimes(2)
    await act(async () => { container.querySelector('[aria-label="Maximize Load per core"]').click() })
    const details = [...container.querySelectorAll('.home-load-detail')]
    expect(details.map(detail => detail.querySelector('h3').textContent)).toEqual(['Laptop', 'Studio', 'Mini', 'Desktop', 'Server'])
    expect(details[0].textContent).toContain('Builder · building · TASK-1 Ship bars')
    expect(details[1].textContent).toContain('5 minutes: 0%')
    expect(details[2].textContent).toContain('Link closed')
    expect(details[2].textContent).toContain('Backlog: 2')
  } finally {
    if (originalShowModal === undefined) delete dialogPrototype.showModal
    else dialogPrototype.showModal = originalShowModal
    if (originalClose === undefined) delete dialogPrototype.close
    else dialogPrototype.close = originalClose
  }
  await act(async () => { rings()[1].click() })
  expect(workload).toHaveBeenCalledTimes(2)
  always()
  expect(cards()).toEqual(['Open tasks'])
  expect(container.querySelector('dialog')).toBeNull()
  await act(async () => { rings()[2].click() })
  always()
  expect(cards()).toEqual(['Development flow', 'Problems', 'Load per core', 'Open tasks by computer'])
  expect(workload).toHaveBeenLastCalledWith('p3')
  expect(container.querySelector('.home-pick').textContent).not.toMatch(/pull request|merge/i)
  await act(async () => { container.querySelector('.home-project-charts button').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p3', 'o1')

  await act(async () => { rings()[3].click() })
  always()
  expect(cards()).toEqual([])

  await home([], undefined, { summary: undefined })
  always()
  expect(rings()).toHaveLength(0)
})

it('charts a week of project problems and lists the task and date for each in Maximize', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  const step = (event, taskId, at, patch = {}) => ({ event, taskId, at, projectId: 'p1', ...patch })
  const baseFacts = { agents: [], steps: [], reviews: [], tasks: [] }
  window.perkos.stats = { get: vi.fn(async ({ from, to }) => ({
    ...baseFacts,
    from, to, nodeId: 'local', nodeName: 'Local',
    projects: [{ id: 'p1', review: 'reviewer' }],
    repairs: [
      step('repair.retried', 'fixed', from, { taskCode: 'TASK-1', reason: 'Check timed out' }),
      step('repair.retried', 'old', from - 1),
      step('repair.asked', 'future', to + 1),
      step('repair.asked', 'asked', to, { taskCode: 'TASK-2', reason: 'Needs a decision' }),
      step('repair.asked', 'reminder', to, { asked: false }),
      step('repair.retried', 'other', to, { projectId: 'p2' }),
    ],
  })) }
  window.perkos.nodes = {
    self: async () => ({ id: 'local', name: 'Local' }),
    list: async () => [{ id: 'linked', name: 'Linked' }],
    call: async (_id, _method, [{ from, to }]) => ({
      ...baseFacts,
      from, to, nodeId: 'linked', nodeName: 'Linked',
      projects: [],
      repairs: [
        step('repair.retried', 'fixed', from + 1, { taskCode: 'TASK-1', reason: 'Check timed out' }),
        step('task.approved', 'manual-task', to, { by: 'person:window' }),
      ],
    }),
  }
  const projects = [{ ...summary.projects[0], home: { components: ['problems'], repository: true } }]
  await home([], undefined, { summary: { ...summary, projects } })

  const card = container.querySelector('.home-chart-grid > section')
  expect([...card.querySelectorAll('.home-chart-legend li')].map(row => row.textContent))
    .toEqual(['Fixed alone1', 'Handed to the person1', 'Moved by hand1'])
  expect(card.querySelector('.home-circle').textContent).toBe('3')
  expect(card.textContent).not.toContain('Check timed out')
  const [[{ from, to }]] = window.perkos.stats.get.mock.calls
  const sixDaysAgo = new Date(to)
  sixDaysAgo.setDate(sixDaysAgo.getDate() - 6)
  sixDaysAgo.setHours(0, 0, 0, 0)
  expect(from).toBe(sixDaysAgo.getTime())

  await act(async () => { card.querySelector('[aria-label="Maximize Problems"]').click() })
  const groups = [...card.querySelectorAll('dialog[open] section')]
  expect(groups.map(group => [
    group.querySelector('h3').textContent,
    group.querySelector('strong').textContent,
    group.querySelector('time').dateTime,
    group.querySelectorAll('li').length,
  ])).toEqual([
    ['Fixed alone', 'TASK-1', sixDaysAgo.toLocaleDateString('sv-SE'), 1],
    ['Handed to the person', 'TASK-2', new Date(to).toLocaleDateString('sv-SE'), 1],
    ['Moved by hand', 'manual-task', new Date(to).toLocaleDateString('sv-SE'), 1],
  ])
  expect(groups[0].textContent).toContain('Check timed out')
})
