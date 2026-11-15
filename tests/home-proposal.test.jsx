// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeView } from '../src/renderer/src/home/HomeView'

// The conversation as text, with the row of buttons Home puts above the box.
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ history, live, above }) => <div><pre data-history>{history.map(message => message.content).join('\n---\n')}</pre><pre data-live>{live?.text ?? ''}</pre>{above}</div> }))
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
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  opened = vi.fn(); started = vi.fn()
  window.perkos = { desks: { list: async () => [{ id: 'development', version: 1, tier: 'public', name: 'Development', description: 'Build software.', seats: 3 }] }, knowledge: { scopes: async () => [] }, onEvent: () => () => {} }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

async function home(history, live) {
  await act(async () => { root.render(<HomeView profile={{ name: 'Ana' }} sparky={sparky} summary={summary} bots={[sparky]} orgs={[{ id: 'o1', name: 'Cafe' }]} history={history} live={live} notice={undefined} onOpenChat={() => {}} onOpenProject={opened} onOpenProjectKnowledge={() => {}} onPickNode={() => {}} onSend={() => {}} onNewProject={() => {}} onStartDesk={started} />) })
  await act(async () => {})
}
const buttons = () => [...container.querySelectorAll('.home-start')].map(each => each.textContent)

it('turns what Sparky proposed into a button, and does nothing until it is pressed', async () => {
  await home(said('It is two tasks from done.\nACTION: open Cafe site'))
  // The person reads the answer, never the line.
  expect(container.querySelector('[data-history]').textContent).toBe('What next?\n---\nIt is two tasks from done.')
  expect(buttons()[0]).toBe('Open Cafe site')
  expect(opened).not.toHaveBeenCalled()
  await act(async () => { container.querySelector('.home-start[data-proposed]').click() })
  expect(opened).toHaveBeenCalledExactlyOnceWith('p1', 'o1')
})

it('starts a desk with the name and goal that were talked through', async () => {
  await home(said('Let us set it up.\nACTION: start Development | Table booking | Guests can book a table online.'))
  expect(buttons()[0]).toBe('Start Table booking on a Development desk')
  await act(async () => { container.querySelector('.home-start[data-proposed]').click() })
  expect(started).toHaveBeenCalledExactlyOnceWith('development', { name: 'Table booking', goal: 'Guests can book a table online' })
  expect(opened).not.toHaveBeenCalled()
})

it('offers nothing for a project or a desk this computer does not have, or while the answer is still arriving', async () => {
  await home(said('Sure.\nACTION: open Payroll'))
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
  expect(container.querySelector('[data-history]').textContent).toBe('What next?\n---\nSure.')
  expect(buttons()[0]).toBe('Start a new project')

  await home(said('Sure.\nACTION: start Trading | Fund | Get rich'))
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()

  // Still arriving: no button from the answer before it, and the half written line stays out of sight.
  await home(said('It is two tasks from done.\nACTION: open Cafe site'), { chatId: 'sparky', turnId: 't', source: 'fake', text: 'Opening it.\nACTION: op', tools: [], approvals: [] })
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
  expect(container.querySelector('pre[data-live]').textContent).toBe('Opening it.')

  // The person spoke last: an older proposal is not offered again.
  await home([...said('Here.\nACTION: open Cafe site'), { role: 'user', content: 'Wait, not yet.', at: 3 }])
  expect(container.querySelector('.home-start[data-proposed]')).toBeNull()
})
