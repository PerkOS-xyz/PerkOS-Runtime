// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatsView } from '../src/renderer/src/chat/ChatsView'
import { chatGroups, filterChats, findChat, localKey, nodeKey } from '../src/shared/chat-list'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: ({ thinking }) => <i data-orb data-thinking={thinking} /> }))

const bot = (id, name, more = {}) => ({ id, name, role: 'builder', runtime: 'codex', model: '', instructions: '', createdAt: 1, orgId: 'cafe', ...more })
const sparky = bot('sparky', 'Sparky', { role: '', avatar: 'sparky', orgId: undefined })
const bots = [bot('ada', 'Ada'), sparky, bot('rev', 'Remy', { role: 'reviewer' }), bot('mia', 'Mia', { orgId: 'agency', role: 'designer' }), bot('free', 'Scout', { orgId: undefined, role: '' }), bot('lost', 'Orphan', { orgId: 'closed' })]
const orgs = [{ id: 'cafe', name: 'Two-Table Cafe' }, { id: 'agency', name: 'Agency' }, { id: 'empty', name: 'Nobody here' }]
const recent = [{ botId: 'rev', orgId: 'cafe', at: 300, snippet: 'Approved.', fromAgent: true }, { botId: 'sparky', at: 200, snippet: 'What next?', fromAgent: false }]
const nodes = [{ id: 'studio', name: 'Studio', state: 'online' }, { id: 'attic', name: 'Attic', state: 'offline' }, { id: 'bare', name: 'Bare', state: 'online' }]
const teams = { studio: { bots: [bot('zed', 'Zed'), bot('s2', 'Sparky', { role: '', avatar: 'sparky', orgId: undefined })] }, attic: { bots: [bot('old', 'Olga')] } }
const list = (more = {}) => chatGroups({ bots, orgs, recent, answering: new Set(), nodes, teams, ...more })

describe('every agent to talk to, in one list', () => {
  it('puts Sparky first, then each business, the agents of none, and each linked computer', () => {
    const groups = list()
    expect(groups.map(group => [group.label, group.rows.map(row => row.bot.name)])).toEqual([
      ['', ['Sparky']],
      // The chat touched last comes first, then by name.
      ['Two-Table Cafe', ['Remy', 'Ada']],
      ['Agency', ['Mia']],
      // No business, or one this computer no longer has. A business with nobody is not listed.
      ['No business', ['Orphan', 'Scout']],
      ['On Studio', ['Sparky', 'Zed']],
      ['On Attic · offline', ['Olga']],
    ])
    // An agent here and one elsewhere never share a key, even with the same id.
    expect(findChat(groups, localKey('sparky'))?.nodeId).toBeUndefined()
    expect(findChat(groups, nodeKey('studio', 's2'))?.nodeId).toBe('studio')
    expect(new Set(groups.flatMap(group => group.rows.map(row => row.key))).size).toBe(9)
    expect(findChat(groups, 'here:gone')).toBeUndefined()
    expect(findChat(groups, undefined)).toBeUndefined()
  })

  it('says what was last said in a chat this computer keeps, who is answering, and whose computer is off', () => {
    const groups = list({ answering: new Set(['ada']) })
    expect(findChat(groups, localKey('rev'))).toMatchObject({ snippet: 'Approved.', fromAgent: true, at: 300, working: false, offline: false })
    expect(findChat(groups, localKey('ada'))).toMatchObject({ working: true })
    expect(findChat(groups, localKey('ada'))?.snippet).toBeUndefined()
    expect(findChat(groups, nodeKey('attic', 'old'))).toMatchObject({ offline: true, working: false })
    expect(findChat(groups, nodeKey('studio', 'zed'))).toMatchObject({ offline: false })
  })

  it('finds an agent by its name or its role', () => {
    const groups = list()
    expect(filterChats(groups, '  SPARK ').map(group => group.label)).toEqual(['', 'On Studio'])
    expect(filterChats(groups, 'reviewer').flatMap(group => group.rows.map(row => row.bot.name))).toEqual(['Remy'])
    expect(filterChats(groups, 'nobody')).toEqual([])
    expect(filterChats(groups, '')).toEqual(groups)
  })
})

describe('the Chat screen', () => {
  let root
  let container
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(() => { act(() => root.unmount()); container.remove() })
  const rows = () => [...container.querySelectorAll('.chats-row')]
  const type = async (value) => {
    const input = container.querySelector('input[type="search"]')
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  it('lists every agent, marks the one whose conversation shows, and hands over the one that is pressed', async () => {
    const picked = vi.fn()
    const groups = list({ answering: new Set(['ada']) })
    await act(async () => { root.render(<ChatsView groups={groups} picked={localKey('sparky')} onPick={picked}><p data-pane>conversation</p></ChatsView>) })
    expect([...container.querySelectorAll('.chats-scroll h3')].map(each => each.textContent)).toEqual(['Two-Table Cafe', 'Agency', 'No business', 'On Studio', 'On Attic · offline'])
    expect(rows().map(row => row.querySelector('.chats-row-name > span').textContent)).toEqual(['Sparky', 'Remy', 'Ada', 'Mia', 'Orphan', 'Scout', 'Sparky', 'Zed', 'Olga'])
    expect(rows().filter(row => row.getAttribute('aria-current') === 'true')).toHaveLength(1)
    expect(rows()[0].getAttribute('aria-current')).toBe('true')
    // What each row says under the name: the last message, that it is answering, its role, or that nothing was said yet.
    expect(rows().map(row => row.querySelector('.chats-row-last').textContent)).toEqual(['You: What next?', 'Approved.', 'Answering now', 'designer', 'builder', 'No messages yet', 'No messages yet', 'builder', 'builder'])
    expect(rows()[2].querySelector('[data-orb]').dataset.thinking).toBe('true')
    expect(rows()[8].dataset.offline).toBe('true')
    // The conversation of the picked agent sits beside the list.
    expect(container.querySelector('.chats-pane [data-pane]').textContent).toBe('conversation')
    await act(async () => { rows()[7].click() })
    expect(picked).toHaveBeenCalledExactlyOnceWith(findChat(groups, nodeKey('studio', 'zed')))
  })

  it('narrows the list as a name is typed, and says when nobody has it', async () => {
    await act(async () => { root.render(<ChatsView groups={list()} picked={undefined} onPick={() => {}}><p /></ChatsView>) })
    await type('re')
    expect(rows().map(row => row.querySelector('.chats-row-name > span').textContent)).toEqual(['Remy'])
    await type('zzz')
    expect(rows()).toHaveLength(0)
    expect(container.querySelector('.chats-none').textContent).toBe('No agent by that name.')
    await act(async () => { root.render(<ChatsView groups={[]} picked={undefined} onPick={() => {}}><p /></ChatsView>) })
    await type('')
    expect(container.querySelector('.chats-none').textContent).toBe('No agents yet.')
  })
})
