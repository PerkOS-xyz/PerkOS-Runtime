// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeView } from '../src/renderer/src/home/HomeView'
import { MergeUpdateWait } from '../src/renderer/src/nodes/LocalUpdate'
import { sparkyAvailability } from '../src/shared/sparky-recovery'
import { OnDevice } from '../src/renderer/src/remote/device'
import { deskCard, readDesk } from '../src/shared/desks'
import operations from '../docs/desks/operations-routine.json'
import themeStudio from '../docs/desks/theme-studio.json'

// The conversation as text, with the row of buttons Home puts above the box.
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ history, live, completed, above, foot, onSend, onSpokenSend, card }) => <div><pre data-completed>{completed?.content ?? ''}</pre><pre data-history>{history.map(message => message.content).join('\n---\n')}</pre><pre data-live>{live?.text ?? ''}</pre>{history.map((message, index) => <React.Fragment key={index}>{card?.(message)}</React.Fragment>)}{above}{foot}
  {onSpokenSend && ['', 'yes', 'no', 'maybe'].map(text => <button type="button" data-spoken={text} key={text} onClick={() => { if (text === 'yes' || text === 'no') onSpokenSend(text, history.at(-1)?.id); else if (text !== '') onSend(text) }} />)}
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
  await act(async () => { root.render(<OnDevice.Provider value={more.onDevice === true}><HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={'summary' in more ? more.summary : summary} firstDay={more.firstDay === true} approvalCount={more.approvalCount} bots={[sparky]} orgs={[{ id: 'o1', name: 'Cafe' }]} runtimes={more.runtimes ?? []} modelProblem={sparkyAvailability(sparky, more.runtimes ?? [])} sparkyRecovery={more.sparkyRecovery} mergeUpdateNotice={more.mergeUpdateNotice} history={history} live={live} completed={more.completed} notice={more.notice} onOpenChat={() => {}} onOpenProject={opened} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={sent} onNewProject={more.onNewProject ?? (() => {})} onNewAgent={more.onNewAgent ?? (() => {})} onStartDesk={started} /></OnDevice.Provider>) })
  await act(async () => {})
}
/** Home with the talk open, as it is once the person said or opened something. */
async function talk(history, live, more) {
  await home(history, live, more)
  await act(async () => { container.querySelector('.home-start[data-opens]')?.click() })
}
const alone = () => container.querySelector('main').dataset.alone
const buttons = () => [...container.querySelectorAll('.home-start')].map(each => each.textContent)

it('shows a linked merger’s update wait with Sparky’s conversation closed', async () => {
  const computer = { mergeUpdateWaitSince: Date.now() - 5 * 60_000 }
  await home([], undefined, { mergeUpdateNotice: <MergeUpdateWait computer={computer} name="Mac Studio" /> })
  expect(container.querySelector('.home-dashboard [role="status"]').textContent).toBe('Mac Studio · Merges waiting for an update · 5 min')
  await home([], undefined, { mergeUpdateNotice: <MergeUpdateWait computer={{}} name="Mac Studio" /> })
  expect(container.textContent).not.toContain('Merges waiting for an update')
})

it('shows the dashboard beside Sparky and opens the talk with the first word', async () => {
  await home(said('It is two tasks from done.\nACTION: open Cafe site'))
  const chat = container.querySelector('.home-dashboard').nextElementSibling
  expect(chat.className).toBe('home-sparky')
  expect(chat.getAttribute('aria-label')).toBe('Sparky on Home')
  expect(chat.querySelector('.home-sparky-words strong').textContent).toBe('Sparky Admin')
  expect(alone()).toBe('true')
  expect(container.querySelector('[data-history]').textContent).toBe('')
  expect(container.querySelector('.home-map')).toBeNull()
  // The dashboard keeps the knowledge panel folded until opened.
  expect(container.querySelector('.home-map-rail button').getAttribute('aria-label')).toBe('Show the knowledge graph and notes')
  expect(container.querySelector('main').dataset.knowledge).toBe('closed')
  expect(buttons()).toEqual(['Start a new project', 'What needs me today?', 'What can you do?', 'Our conversation', 'Map and notes'])
  await act(async () => { container.querySelector('.home-active button').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1', 'o1')

  await act(async () => { container.querySelector('[data-say]').click() })
  expect(sent).toHaveBeenCalledExactlyOnceWith('Hello')
  expect(alone()).toBe('false')
  expect(container.querySelector('[data-history]').textContent).toContain('It is two tasks from done.')
  // Opening and folding knowledge preserves the conversation and records the choice.
  expect(container.querySelector('.home-map')).toBeNull()
  expect(container.querySelector('main').dataset.knowledge).toBe('closed')
  expect(container.querySelector('.home-pick')).not.toBeNull()
  await act(async () => { container.querySelector('.home-map-rail button').click() })
  expect(container.querySelector('.home-map')).not.toBeNull()
  expect(container.querySelector('main').dataset.knowledge).toBe('open')
  expect(window.localStorage.getItem('perkos.home.knowledge')).toBe('1')
  // Knowledge replaces the data side, and the talk with Sparky stays.
  expect(container.querySelector('.home-pick')).toBeNull()
  expect(container.querySelector('[data-history]').textContent).toContain('It is two tasks from done.')
  await act(async () => { container.querySelector('.home-map-fold').click() })
  expect(container.querySelector('.home-map')).toBeNull()
  expect(container.querySelector('.home-pick')).not.toBeNull()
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

it.each(['yes', 'no', 'maybe'])('sends the Home card’s spoken reply %s through chat', async reply => {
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
  expect(decideProposal).not.toHaveBeenCalled()
  if (reply === 'maybe') {
    expect(sent).toHaveBeenCalledExactlyOnceWith(reply)
    expect(container.querySelector('.sparky-proposal-buttons')).not.toBeNull()
  } else {
    expect(sent).toHaveBeenCalledExactlyOnceWith(reply, 'proposal')
    await talk([...history, { role: 'user', content: reply, at: 3 },
      { id: 'result-proposal', role: 'assistant', content: reply === 'yes' ? 'Done: Create Menu.' : 'Cancelled', at: 4 }])
    expect(container.querySelector('.sparky-proposal-buttons')).toBeNull()
  }
})

it.each([true, false])('retries the selected project and keeps the card open when the retry succeeds: %s', async recovered => {
  let finishRetry
  const retryProject = vi.fn(() => new Promise(resolve => { finishRetry = resolve }))
  const decideProposal = vi.fn()
  window.perkos.home = { retryProject, decideProposal }
  const missingProjects = [{ projectId: 'campaign', name: 'Holiday campaign' }, { projectId: 'gifts', name: 'Gift shop' }]
  const card = { kind: 'proposal', intro: '', available: true, missingProjects,
    rows: [{ label: 'Cafe site · Create Menu', details: ['Waits for Cafe site: Update prices'] }] }
  const message = { id: 'proposal', role: 'assistant', content: 'Create Menu in Cafe site.', at: 2, card }
  const button = label => [...container.querySelectorAll('.sparky-card button')].find(button => button.textContent.trim() === label)
  await talk([message])
  expect(button('Retry Holiday campaign')).toBeDefined()
  await act(async () => { button('Retry Gift shop').click() })
  expect(retryProject).toHaveBeenCalledExactlyOnceWith('proposal', 'gifts')
  expect(button('Retrying Gift shop…').disabled).toBe(true)
  expect(button('Do it').disabled).toBe(true)
  expect(container.querySelector('.sparky-card').textContent).toContain('Cafe site · Create Menu')

  const retryResult = recovered ? 'Retry for Gift shop completed.' : 'Retry for Gift shop left work missing.'
  await act(async () => { finishRetry() })
  await home([{ ...message, card: { ...card, retryResult,
    missingProjects: recovered ? missingProjects.slice(0, 1) : missingProjects,
    rows: recovered ? [...card.rows, { label: 'Gift shop · List gift bundles', details: [] }] : card.rows,
  } }])
  expect(container.querySelector('.sparky-card [role="status"]').textContent).toBe(retryResult)
  expect(Boolean(button('Retry Gift shop'))).toBe(!recovered)
  expect(button('Retry Holiday campaign').disabled).toBe(false)
  expect(button('Do it').disabled).toBe(false)
  expect(container.querySelector('.sparky-card').textContent).toContain('Waits for Cafe site: Update prices')
  expect(decideProposal).not.toHaveBeenCalled()
  expect(sent).not.toHaveBeenCalled()
  await home([message], undefined, { onDevice: true })
  expect(button('Retry Gift shop')).toBeUndefined()
})

it('opens the wizard with the name and goal that were talked through', async () => {
  window.perkos.desks.get = async id => ({ id, name: 'Development', description: 'Build software.', steps: [], seats: [] })
  const look = vi.fn(async () => undefined)
  window.perkos.desks.look = look
  await talk(said('Let us set it up.\nACTION: start Development | Table booking | Guests can book a table online. | /tmp/table'))
  const card = container.querySelector('.sparky-card')
  expect(card.textContent).toContain('Desk: Development')
  const button = [...card.querySelectorAll('button')].find(each => each.textContent.trim() === 'Open in wizard')
  await act(async () => button.click())
  expect(started).toHaveBeenCalledExactlyOnceWith('development', { name: 'Table booking', goal: 'Guests can book a table online', folder: '/tmp/table' })
  expect(look).not.toHaveBeenCalled()
  expect(opened).not.toHaveBeenCalled()
})

it.each([
  ['support-triage', 'Support Triage', 'Turn approved support summaries into a diagnosis and a next action.', 'Triage a test report'],
  ['operations-routine', 'Operations Routine', 'Investigate a reported operational anomaly.', 'Investigate a short export'],
])('shows the catalogue description and opens %s for setup', async (id, name, description, goal) => {
  const desk = { id, version: 1, tier: 'public', name, description, seats: [] }
  const create = vi.fn(async () => {})
  window.perkos.desks.list = async () => [desk]
  window.perkos.desks.create = create
  window.perkos.desks.get = async wanted => {
    expect(wanted).toBe(id)
    return { ...desk, steps: [] }
  }
  await talk(said(`${name} fits this goal.\nACTION: start ${name} | Desk test | ${goal} | | seats: {}`))
  const card = container.querySelector('.sparky-card')
  expect(container.querySelector('.sparky-proposal-text').textContent).toBe(description)
  const button = [...card.querySelectorAll('button')].find(each => each.textContent.trim() === 'Open in wizard')
  await act(async () => button.click())
  expect(started).toHaveBeenCalledExactlyOnceWith(id, { name: 'Desk test', goal })
  expect(opened).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it.each([
  ['setup', 'ACTION: start Operations Routine'],
  ['with seats', 'ACTION: start Operations Routine | Short export | Investigate the anomaly | | seats: {"Second Builder":"Reviewer"}'],
])('shows the actual Operations seats, review and access for a recommendation %s', async (_case, action) => {
  const desk = readDesk(operations)
  const create = vi.fn(async () => {})
  window.perkos.desks.list = async () => [deskCard(desk)]
  window.perkos.desks.get = async id => {
    expect(id).toBe(desk.id)
    return desk
  }
  window.perkos.desks.create = create
  const request = 'I need a Desk to investigate a daily export with 12 of 20 rows, write a research memo, and draft an escalation from accepted findings in a regular folder. What Desk should I choose? Recommend the existing Desk that fits and open its setup for my review without creating anything.'
  const falseClaims = 'This desk has a Builder, Head Reviewer, Second Builder, and Full access. It executes immediately.'
  const reply = { id: 'recommended', role: 'assistant', at: 2, content: falseClaims + '\n' + action }
  await talk([{ role: 'user', at: 1, content: request }, reply], undefined, { completed: reply })
  const card = container.querySelector('.sparky-card')
  expect(container.querySelector('[data-history]').textContent).toContain(request)
  expect(container.querySelector('[data-completed]').textContent).toBe(desk.description)
  expect(container.querySelector('.sparky-proposal-text').textContent).toBe(desk.description)
  expect(card.textContent).toContain('Operations investigator · builder')
  expect(card.textContent).toContain('Escalation writer · builder')
  expect(card.textContent).toContain('Access: Ask first')
  expect(card.textContent).toContain('Review: You')
  expect(card.textContent).toContain('Folder: Choose in setup')
  expect(card.textContent).toContain('Board: Start automatically when a builder is eligible')
  expect(card.textContent).toContain('Optional first task: waits for you to start it.')
  expect(container.textContent).not.toMatch(/Head Reviewer|Second Builder|Full access|executes immediately/)
  expect(card.querySelector('button.primary')).toBeNull()
  expect(started).not.toHaveBeenCalled()
  await act(async () => [...card.querySelectorAll('button')].find(each => each.textContent.trim() === 'Open in wizard').click())
  expect(started.mock.calls[0][0]).toBe(desk.id)
  expect(started.mock.calls[0][1]).not.toHaveProperty('seats')
  expect(create).not.toHaveBeenCalled()
})

it('opens Theme Studio setup with the brief intact when an incomplete reply suggests a folder and seats', async () => {
  const desk = readDesk(themeStudio)
  const create = vi.fn(async () => {})
  const look = vi.fn(async () => {})
  window.perkos.desks.list = async () => [deskCard(desk)]
  window.perkos.desks.get = async () => desk
  window.perkos.desks.look = look
  window.perkos.desks.create = create
  const goal = 'Verify contrast and review board and chat previews without logos.'
  await talk(said('Theme Builder can do it.\nACTION: start Theme Studio | Portable Dark | ' + goal
    + ' /Users/theme-studio/test | seats: {"Theme Builder":"Sparky", "Contrast Reviewer":"Sparky"}'))
  const card = container.querySelector('.sparky-card')
  expect(card.textContent).toContain(goal)
  expect(card.textContent).toContain('Theme designer · builder')
  expect(card.textContent).toContain('Theme reviewer · reviewer')
  expect(card.textContent).not.toMatch(/Theme Builder|Contrast Reviewer|\/Users\/theme-studio/)
  expect(card.querySelector('button.primary')).toBeNull()
  const setup = [...card.querySelectorAll('button')].find(each => each.textContent.trim() === 'Open in wizard')
  await act(async () => setup.click())
  expect(started).toHaveBeenCalledExactlyOnceWith(desk.id, { name: 'Portable Dark', goal })
  expect(look).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it('routes an undecided Desk recommendation to the picker for the person to choose', async () => {
  const create = vi.fn(async () => {})
  window.perkos.desks.create = create
  await talk(said('Which outcome should come first?\nACTION: start | Booking work | Investigate a report or check code | | seats: {}'))
  const card = container.querySelector('.sparky-card')
  expect(card.textContent).toContain('Choose a desk.')
  const button = label => [...card.querySelectorAll('button')].find(each => each.textContent.trim() === label)
  expect(button('Create')).toBeUndefined()
  await act(async () => button('Open in wizard').click())
  expect(started).toHaveBeenCalledExactlyOnceWith(undefined, { name: 'Booking work', goal: 'Investigate a report or check code' })
  expect(create).not.toHaveBeenCalled()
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

it('explains an unusable model even when the assistant still advertises models', async () => {
  await home([], undefined)
  expect(container.querySelector('.home-model')).toBeNull()
  const runtime = { id: sparky.runtime, label: 'Codex', state: 'needs-setup', local: false,
    models: ['gpt'], defaultModel: 'gpt', actions: [{ id: 'login' }], cli: { installed: true, signedIn: false } }
  const openModels = vi.fn()
  await home([], undefined, { runtimes: [runtime], sparkyRecovery: { openModels } })
  expect(container.querySelector('.home-model').textContent).toBe('I am signed out of Codex on this computer. Sign in under Settings, Models')
  expect(container.querySelector('.model-switch-place').textContent).toBe('Not available')
  await act(async () => { container.querySelector('.home-model button').click() })
  expect(openModels).toHaveBeenCalledOnce()
})

it('displays the latest exchange in the voice panel and omits proposal metadata', async () => {
  const reply = 'The Cafe site is halfway done. Would you like to open it?'
  await home([{ role: 'user', content: 'Hello', at: 0 }, ...said(reply + '\nACTION: open Cafe site')])
  const panel = container.querySelector('.home-sparky-voice')
  expect(panel.querySelector('.home-sparky-reply').textContent).toBe(reply)
  expect(panel.querySelector('.home-sparky-heard').textContent).toBe('You said What next?')

  await home(said(reply), { chatId: 'sparky', turnId: 't', source: 'fake', text: 'Would you like to see the board?\nACT', tools: [], approvals: [] })
  expect(panel.querySelector('.home-sparky-reply').textContent).toBe('Would you like to see the board?')

  // A long answer shows only its opening next to his face; the whole of it opens with the conversation.
  const long = 'I cannot do that from here, but you can add it in a minute:\n\n1. Open the project.\n2. Press + Task.\n3. Paste the text below and save it.\n\n' + 'More words. '.repeat(40)
  act(() => root.unmount()); root = createRoot(container)
  await home(said(long))
  const voice = () => container.querySelector('.home-sparky-voice')
  expect(voice().querySelector('.home-sparky-reply').textContent).toBe('I cannot do that from here, but you can add it in a minute:')
  expect(alone()).toBe('true')
  await act(async () => { voice().querySelector('.home-sparky-more').click() })
  expect(alone()).toBe('false')
  expect(voice().querySelector('.home-sparky-more')).toBeNull()
  expect(container.querySelector('[data-history]').textContent).toContain('3. Paste the text below and save it.')

  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/\.home-sparky-reply \{[^}]*font-size: clamp\(17px, 1.5vw, 21px\)/)
  expect(css).toMatch(/\[data-talk='listening'\] \.home-sparky-glow \{[^}]*animation-duration: 2.4s/)
  expect(css).toMatch(/\[data-talk='speaking'\] \.home-sparky-glow \{[^}]*var\(--sparky-75\)/)
})

it('shows the age of the answer under the headline', async () => {
  const at = Date.now() - 86_400_000
  const history = [
    { role: 'user', content: 'What next?', at: at - 86_400_000 },
    { role: 'assistant', content: 'The Cafe site is halfway done.', at },
  ]
  await home(history)
  const headline = container.querySelector('.home-sparky-reply')
  expect(headline.nextElementSibling.textContent).toBe('Answered 1 d ago')

  await home(history, { chatId: 'sparky', turnId: 't', source: 'fake', text: 'Here is the latest.', tools: [], approvals: [] })
  expect(headline.parentElement.textContent).not.toContain('Answered')
})

it.each(['closed card', 'result message'])('marks a proposal answer as already decided given a %s', async state => {
  const proposal = {
    id: 'proposal', role: 'assistant', content: "I've put this task on a card for you to confirm.", at: 3,
    card: { kind: 'proposal', intro: '', rows: [], available: true },
  }
  await home([proposal])
  const words = container.querySelector('.home-sparky-words')
  expect(words.textContent).not.toContain('This card was already decided.')

  await home(state === 'closed card'
    ? [{ ...proposal, card: { ...proposal.card, available: false } }]
    : [{ id: 'result-proposal', role: 'assistant', content: 'Task added.', at: 2 }, proposal])
  expect(words.querySelector('.home-sparky-reply').textContent).toBe(proposal.content)
  expect(words.textContent).toContain('This card was already decided.')
  expect(container.querySelector('.sparky-proposal-buttons')).toBeNull()
})

it('offers the first day its own starts until there is a project', async () => {
  const empty = { ...summary, projects: [] }
  const question = () => container.querySelector('.home-sparky-reply').textContent
  const project = vi.fn(); const agent = vi.fn()
  await home([], undefined, { summary: empty, firstDay: true, onNewProject: project, onNewAgent: agent })
  expect(question()).toBe('Would you like to start your first project?')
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
    expect(before.slice(0, 3)).toEqual(firstDay ? ['Would you like to start your first project?', 'Start a project', 'Add an agent'] : ['Would you like to see what needs your attention?', 'Start a new project', 'What needs me today?'])
  }
  // A summary with no project of this computer is not a first day by itself: the work may be on a linked computer.
  act(() => root.unmount()); root = createRoot(container)
  await home([], undefined, { summary: empty })
  expect(buttons().slice(0, 3)).toEqual(['Start a new project', 'What needs me today?', 'What can you do?'])
})


it('shows each reported reason beside the computer’s builder count', async () => {
  const cases = [
    [0, { kind: 'pressure', memoryFreePercent: 6, swapUsedPercent: 89 }, 'Memory pressure · 6% memory free, 89% swap used'],
    [0, { kind: 'limit', limit: 0 }, 'Builder limit set to 0'],
    [3, { kind: 'installing' }, 'Installing an update'],
    [3, undefined, undefined],
    [3, undefined, '3 builders free: no task is ready to build'],
  ]
  window.perkos.home = { workload: async () => ({ computers: cases.map(([allowed, builderHold, line], index) => ({
    id: `c${index}`, name: `Computer ${index}`, loadPerCorePercent: [22], builderSlots: { used: 0, allowed }, builderHold,
    ...(index === 4 && { idleReason: line }),
  })) }) }
  await home([], undefined, { summary })
  expect([...container.querySelectorAll('.home-computer')].map(card =>
    [...card.querySelectorAll('small')].map(label => label.textContent),
  )).toEqual(cases.map(([allowed, hold, line], index) => [
    ...(index === 0 ? ['This computer'] : []), ...(!hold && line ? [line] : []),
    `0 of ${allowed} builders busy`, ...(hold ? [line] : []), 'Load per core',
  ]))
})

it('refreshes builder workload on its timer even when the board summary changes repeatedly', async () => {
  vi.useFakeTimers()
  const idleNotice = 'Nothing is ready to build. 2 tasks wait for another task, and 1 task waits for you. PerkOS is reserved for merges and merge checks.'
  const workload = vi.fn()
    .mockResolvedValueOnce({ computers: [], idleNotice })
    .mockResolvedValueOnce({ computers: [] })
  window.perkos.home = { workload }
  try {
    await home([], undefined, { summary })
    expect(container.querySelector('.home-dashboard .builder-idle-notice')?.textContent).toBe(idleNotice)
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    await home([], undefined, { summary: { ...summary } })
    await act(async () => vi.advanceTimersByTimeAsync(9_999))
    expect(workload).toHaveBeenCalledOnce()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(workload).toHaveBeenCalledTimes(2)
    expect(container.querySelector('.builder-idle-notice')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('shows global totals, project focus and computer gauges at the load thresholds', async () => {
  const baseline = summary.projects[0]
  const projects = [
    { ...baseline, total: 8, done: 3, doneToday: 2, review: 2, working: 2, home: { mergedToday: 3, pullRequests: 1, problems: { failed: 0, sentBack: 0, mergeBlocked: 0 } },
      building: [{ id: 't1', code: 'TASK-1', name: 'Build menu', agentName: 'Builder', ownerNode: 'c0' }, { id: 't2', name: 'Build footer', ownerNode: 'c1' }] },
    { ...baseline, projectId: 'p2', name: 'Research', done: 0, doneToday: 0, home: { problems: { failed: 2, sentBack: 0, mergeBlocked: 1 } } },
    ...['p3', 'p4'].map(projectId => ({ ...baseline, projectId, name: 'Empty', total: 0 })),
  ]
  const computers = [69, 70, 99, 100, null].map((load, index) => ({
    id: 'c' + index, name: 'Computer ' + index, loadPerCorePercent: [load],
    ...(load === null && { reason: 'Link closed' }), builderSlots: { used: 1, allowed: index === 3 ? 0 : 3, setting: index === 0 ? 'auto' : 3 },
  }))
  const workload = vi.fn(async () => ({ computers }))
  window.perkos.home = { workload }
  await home([], undefined, { summary: { ...summary, projects }, approvalCount: 0 })
  expect(workload).toHaveBeenCalledExactlyOnceWith()
  const query = selector => container.querySelector(selector)
  const rows = selector => [...container.querySelectorAll(selector)]
  expect(rows('.home-headlines > div').map(tile => [tile.querySelector('dt').textContent, tile.querySelector('b').textContent, tile.querySelector('small')?.textContent])).toEqual([
    ['Approvals', '0', undefined], ['Building', '2', 'On 2 computers'],
    ['In review', '2', '1 pull request open'], ['Merged today', '3', undefined],
  ])
  expect(rows('.home-project-focus p').map(line => line.textContent)).toEqual([
    'No project alerts.', '2 tasks building · 2 tasks in review', '2 tasks finished today', '3 of 8 finished overall',
  ])
  expect(query('[aria-label="Needs attention"] h3').textContent).toBe('Needs attention')
  expect(query('[aria-label="Project issues"]')).toBeNull()
  expect(query('.home-building').textContent).toContain('TASK-1 Build menuBuilder · Computer 0')
  expect(rows('.home-computer').map(card => card.dataset.load)).toEqual(['healthy', 'high', 'high', 'full', 'unknown'])
  expect(query('.home-slots').textContent).toBe('1 of 3 builders busy · 3 allowed (Auto)')
  expect(rows('.home-slots')[1].textContent).toContain('3 allowed (set here)')
  expect(rows('.home-slots')[3].textContent).toContain('0 allowed (3 set here)')
  expect(rows('.home-computer:first-child .home-slots i').map(slot => slot.dataset.used)).toEqual(['true', 'false', 'false'])
  expect(query('[data-load="unknown"]').textContent).toContain('Link closed')
  expect(query('[data-load="unknown"] .home-gauge-fill')).toBeNull()
  const donuts = rows('.home-active button')
  expect(donuts).toHaveLength(2)
  const segments = donut => [...donut.querySelectorAll('circle')].map(circle => [
    circle.dataset.step, circle.getAttribute('stroke-dasharray'), circle.getAttribute('stroke-dashoffset'),
  ])
  expect(segments(donuts[0])).toEqual([
    ['Done', '37.5 100', '0'], ['Review', '25 100', '-37.5'],
    ['Building', '25 100', '-62.5'], ['Waiting', '12.5 100', '-87.5'],
  ])
  expect(segments(donuts[1])).toEqual([['Waiting', null, '0']])
  expect(donuts.map(donut => donut.querySelector('.home-donut-center').textContent)).toEqual(['38%done', '0%done'])
  expect(donuts.map(donut => [...donut.querySelectorAll('.home-donut-legend > span')].map(item => item.textContent))).toEqual([
    ['Done 3', 'Review 2', 'Building 2', 'Waiting 1'], ['Done 0', 'Review 0', 'Building 0', 'Waiting 4'],
  ])
  const chart = donuts[0].querySelector('svg[role="img"]')
  expect(document.getElementById(chart.getAttribute('aria-labelledby')).textContent).toBe('38% done. Done 3, Review 2, Building 2, Waiting 1.')
  expect(query('[aria-label="Active projects"] p').textContent).toBe('2 projects with no tasks')
  await act(async () => { const select = query('[aria-label="Focus project"]'); select.value = 'p2'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(rows('[aria-label="Project issues"] li').map(issue => issue.textContent)).toEqual(['2 failed', '1 merge blocked'])
  expect(query('.home-building')).toBeNull()
  expect(workload).toHaveBeenCalledTimes(1)
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/data-overdue='true'[^\n]+var\(--home-overdue\)/)
  expect(css).toContain('--home-overdue: rgb(var(--logo-end-rgb))')
  expect(css).toContain('--load-ink: var(--ember)')
  expect(css).toContain('--load-ink: var(--home-load-full)')
  expect(css).toContain('stroke: var(--load-ink, var(--ok))')
  expect(css).toMatch(/data-load='unknown'[^\n]+stroke-dasharray: 4 5/)
})

it('shows a full Done ring and reveals active projects beyond the first six', async () => {
  const projects = Array.from({ length: 7 }, (_, index) => ({
    ...summary.projects[0], projectId: `project-${index}`, name: `Project ${index + 1}`, done: 4,
  }))
  await home([], undefined, { summary: { ...summary, projects } })
  const section = container.querySelector('[aria-label="Active projects"]')
  const donuts = () => [...section.querySelectorAll('.home-active button')]
  expect(donuts()).toHaveLength(6)
  const fullRing = donuts()[0].querySelectorAll('circle')
  expect(fullRing).toHaveLength(1)
  expect(fullRing[0].dataset.step).toBe('Done')
  expect(fullRing[0].hasAttribute('stroke-dasharray')).toBe(false)
  expect(donuts()[0].querySelector('.home-donut-center').textContent).toBe('100%done')
  const more = section.querySelector('button[aria-expanded="false"]')
  expect(more.textContent).toBe('More (1)')
  await act(async () => { more.click() })
  expect(more.getAttribute('aria-expanded')).toBe('true')
  expect(donuts()).toHaveLength(7)
  await act(async () => { donuts()[6].click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('project-6', 'o1')
  await act(async () => { more.click() })
  expect(donuts()).toHaveLength(6)
})


it.each([
  ['I could investigate the export or triage a customer’s report. Help me choose a Desk.', ''],
  ['Podría investigar la exportación o revisar un reporte. ¿Me puedes ayudar a elegir un Desk?',
    '\nACTION: start <Desk name> | <Project name> | <Goal in one sentence> | /tmp/invented | seats: {"role":"agent"}'],
])('offers the existing picker after an explicit choice request without a selected Desk', async (content, action) => {
  const create = vi.fn()
  const look = vi.fn()
  window.perkos.desks.create = create
  window.perkos.desks.look = look
  const list = window.perkos.desks.list
  window.perkos.desks.list = async () => [...await list(), deskCard(readDesk(operations))]
  const question = { role: 'user', content, at: 1 }
  const reply = { role: 'assistant', content: 'Which outcome should come first?' + action, at: 2 }
  await talk([question, reply])
  expect(container.querySelector('[data-history]').textContent).toContain('Which outcome should come first?')
  expect(container.querySelector('.sparky-card')).toBeNull()
  expect(buttons().filter(label => label === 'Choose a Desk')).toHaveLength(1)
  expect(started).not.toHaveBeenCalled()
  const choose = [...container.querySelectorAll('button')].find(button => button.textContent === 'Choose a Desk')
  await act(async () => choose.click())
  expect(started).toHaveBeenCalledExactlyOnceWith(undefined, {})
  expect(create).not.toHaveBeenCalled()
  expect(look).not.toHaveBeenCalled()
})

it('keeps the normal Home action for incomplete turns, paired devices, and unrelated questions', async () => {
  const list = window.perkos.desks.list
  const desk = readDesk(operations)
  window.perkos.desks.list = async () => [...await list(), deskCard(desk)]
  window.perkos.desks.get = async () => desk
  const question = { id: 'request-1', role: 'user', content: 'Help me choose a Desk.', at: 1 }
  const reply = { id: 'answer-1', replyTo: question.id, role: 'assistant', content: 'Which outcome should come first?', at: 2 }
  await talk([question, { ...reply, partial: true }])
  expect(buttons()).not.toContain('Choose a Desk')
  await talk([question, { ...reply, replyTo: 'older-request' }])
  expect(buttons()).not.toContain('Choose a Desk')
  await talk([{ ...question, sparkyRequest: { canPropose: false } }, reply])
  expect(buttons()).not.toContain('Choose a Desk')
  await talk([question, reply], undefined, { onDevice: true })
  expect(buttons()).not.toContain('Choose a Desk')
  await talk([{ ...question, content: 'Why did Sparky say "Help me choose a Desk"?' }, reply])
  expect(buttons()).not.toContain('Choose a Desk')
  await talk([question, { ...reply, content: 'Operations fits.\nACTION: start Operations Routine | Daily export | Check missing rows' }])
  expect(buttons()).not.toContain('Choose a Desk')
  expect(container.querySelector('.sparky-card')?.textContent).toContain('Open in wizard')
})
