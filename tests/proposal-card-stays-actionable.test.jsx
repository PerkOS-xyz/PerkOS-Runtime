// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HomeView } from '../src/renderer/src/home/HomeView'

vi.mock('../src/renderer/src/chat/Conversation', () => ({
  Conversation: ({ history, card }) => history.map(message => <React.Fragment key={message.id}>{card(message)}</React.Fragment>),
}))
vi.mock('../src/renderer/src/knowledge/KnowledgeView', () => ({ KnowledgeView: () => null, categoryHue: () => 0 }))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

const sparky = { id: 'sparky', name: 'Sparky', runtime: 'fake', model: '' }
const proposal = (id, fields) => ({
  id, role: 'assistant', content: 'I suggest this task.', at: 1,
  card: { kind: 'proposal', available: true, intro: '', rows: [{ label: 'Update TASK-607', details: [] }], ...fields },
})

let root, container, decideProposal
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  decideProposal = vi.fn(async () => {})
  window.perkos = { desks: { list: async () => [] }, home: { decideProposal }, onEvent: () => () => {} }
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.perkos
})

const render = history => act(async () => root.render(
  <HomeView profile={{ name: 'Ana' }} sparky={sparky} bots={[sparky]} orgs={[]} runtimes={[]} history={history} />,
))
const cards = () => [...container.querySelectorAll('.sparky-card')]
const buttons = card => [...card.querySelectorAll('button')].map(button => [button.textContent, button.disabled])
const reason = card => card.querySelector('[role="status"]')?.textContent

it('keeps Do it and Cancel on an older card after an unrelated message and reply', async () => {
  const first = proposal('first')
  await render([first])
  await render([first, { id: 'question', role: 'user', content: 'How is the project?', at: 2 },
    { id: 'answer', role: 'assistant', content: 'It is going well.', at: 3 }])
  expect(buttons(cards()[0])).toEqual([['Do it', false], ['Cancel', false]])
  await act(async () => cards()[0].querySelector('button').click())
  expect(decideProposal).toHaveBeenCalledExactlyOnceWith('first', true, 'button')
})

it('explains replacement on the old card and offers buttons on the newer card', async () => {
  const first = proposal('first')
  await render([first])
  await render([first, proposal('second', { replaces: ['first'] })])
  const [old, replacement] = cards()
  expect(buttons(old)).toEqual([])
  expect(reason(old)).toBe('Replaced by the newer proposal below')
  expect(buttons(replacement)).toEqual([['Do it', false], ['Cancel', false]])
})

it('names a task that changed while the card was open', async () => {
  const first = proposal('first')
  const changed = 'TASK-607 changed since; ask Sparky again'
  const history = vi.fn().mockResolvedValueOnce([first])
    .mockResolvedValueOnce([proposal('first', { available: false, unavailableReason: changed })])
  let onEvent
  window.perkos.chats = { history }
  window.perkos.onEvent = listener => { onEvent = listener; return () => {} }
  await render([first])
  expect(buttons(cards()[0])).toEqual([['Do it', false], ['Cancel', false]])
  await act(async () => onEvent({ type: 'tasks/delta' }))
  expect(buttons(cards()[0])).toEqual([])
  expect(reason(cards()[0])).toBe(changed)
})

it('closes a decided card when refreshed history arrives before the transcript updates', async () => {
  const first = proposal('first')
  window.perkos.chats = { history: async () => [
    proposal('first', { available: false }),
    { id: 'result-first', role: 'assistant', content: 'Cancelled', at: 2 },
  ] }
  await render([first])
  expect(buttons(cards()[0])).toEqual([])
  expect(reason(cards()[0])).toBe('This card was already decided.')
})
