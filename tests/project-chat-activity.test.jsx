// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectChat } from '../src/renderer/src/work/ProjectChat'
import { isActivity } from '../src/shared/chats'

const shown = vi.hoisted(() => ({ history: [] }))
vi.mock('../src/renderer/src/work/MergeTray', () => ({ MergeTray: () => null }))
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ history }) => { shown.history = history; return null } }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

let root
afterEach(() => {
  act(() => root?.unmount())
  vi.unstubAllGlobals()
})

const said = { role: 'user', content: 'What is left to do?', at: 1 }
const answer = { role: 'assistant', content: 'Two tasks.', at: 2, source: 'Claude Code · sonnet', botId: 'sparky' }
const retry = { role: 'assistant', content: 'TASK-7 Menu: Sparky reviews it again: the review was cancelled.', at: 3, source: 'Sparky', botId: 'sparky' }
const merge = { role: 'assistant', content: 'TASK-7 Menu: Merged by Codex on Mac Studio (PR #12)', at: 4, source: 'PerkOS Runtime' }
const sparky = { id: 'sparky', name: 'Sparky', role: 'coordinator' }
const props = { project: { id: 'p', name: 'Project' }, sparky, team: [{ id: 'a', name: 'Author', role: '' }], tasks: [], work: [], answering: () => false, onSpeaker: vi.fn(), onSend: vi.fn(), onCleared: vi.fn() }

it('tells what the app wrote about the work from what somebody said', () => {
  expect([said, answer, retry, merge].map(isActivity)).toEqual([false, false, true, true])
})

it('keeps the activity out of the conversation until the person asks for it', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const container = document.createElement('div')
  root = createRoot(container)
  act(() => root.render(<ProjectChat {...props} history={[said, answer, retry, merge]} />))
  // The conversation alone, and a button that says how much activity waits.
  expect(shown.history).toEqual([said, answer])
  const button = container.querySelector('.room-activity')
  expect(button.textContent).toBe('Activity2')
  expect(button.getAttribute('aria-pressed')).toBe('false')
  act(() => button.click())
  expect(shown.history).toEqual([said, answer, retry, merge])
  expect(container.querySelector('.room-activity').getAttribute('aria-pressed')).toBe('true')
  // An agent's own chat has no activity of the app: nothing to switch.
  act(() => root.render(<ProjectChat {...props} speaker="a" history={[said, answer]} />))
  expect(container.querySelector('.room-activity')).toBeNull()
  expect(shown.history).toEqual([said, answer])
  // With no activity yet, the button is not there.
  act(() => root.render(<ProjectChat {...props} history={[said, answer]} />))
  expect(container.querySelector('.room-activity')).toBeNull()
})
