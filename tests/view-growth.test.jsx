// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as timestamps from '../src/renderer/src/chat/message-time'
import { ProjectChat } from '../src/renderer/src/work/ProjectChat'
import { SparkyPanel } from '../src/renderer/src/work/SparkyPanel'

const SAVED_MESSAGES = 2_000
const BOARD_SIZE = 500
const BOARD_CHANGES = 50
const DRAW_LIMIT = 200
const START = Date.UTC(2026, 10, 28, 12)
const project = { id: 'view-growth', orgId: 'org', name: 'Launch', goal: '', review: 'reviewer', createdAt: START, updatedAt: START }
const sparky = { id: 'sparky', name: 'Sparky', role: 'coordinator', runtime: 'echo', model: '', instructions: '' }
const builder = { ...sparky, id: 'builder', name: 'Builder', role: 'Builder' }
const team = [builder]
const noop = () => {}

const board = Array.from({ length: BOARD_SIZE }, (_, index) => ({
  id: `task-${index + 1}`, code: `TASK-${index + 1}`, projectId: project.id,
  name: `Task ${index + 1}`, prompt: '', status: 'Backlog', priority: 'Medium',
  agentId: builder.id, ownerNode: 'self', createdAt: START, updatedAt: START,
}))

const history = Array.from({ length: SAVED_MESSAGES }, (_, index) => ({
  id: `saved-${index + 1}`, role: index % 2 === 0 ? 'user' : 'assistant',
  content: `Saved message ${index + 1}.`, at: START + index * 1_000,
  ...(index % 2 === 0 ? {} : { botId: sparky.id }),
}))

const sparkyHistory = history.map((message, index) => {
  switch (index % 8) {
    case 1: return { ...message, card: { kind: 'news', items: [{ what: 'sparky', name: sparky.name, line: message.content }] } }
    case 3: return { ...message, card: { kind: 'done', action: 'start', taskIds: [board[index % BOARD_SIZE].id] } }
    case 5: return { ...message, card: { kind: 'proposal', available: false, intro: '', rows: [{ label: message.content, details: [] }] } }
    default: return message
  }
})

let container, root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function measureView() {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ALL)
  let nodes = 0
  while (walker.nextNode() !== null) nodes++
  const messages = container.querySelectorAll('.transcript > .msg.user, .transcript > .msg-row').length
  return { nodes, messages }
}

async function checkBoardChanges(view, render, readBoardUpdate, boardText) {
  // Each settled row formats its timestamp when built, even if React reuses its DOM.
  const messageTime = timestamps.messageTime
  const formatted = new Map()
  const rowDraws = vi.spyOn(timestamps, 'messageTime').mockImplementation((at, now) => {
    // Keep the real timestamp markup without repeatedly constructing Intl formatters.
    if (!formatted.has(at)) formatted.set(at, messageTime(at, now))
    return formatted.get(at)
  })

  await act(async () => root.render(render(board)))
  expect(container.querySelector('.transcript')?.textContent).toContain(history.at(-1).content)
  const initial = measureView()
  expect(initial.messages).toBeGreaterThan(0)
  expect(rowDraws).toHaveBeenCalled()

  let peakNodes = initial.nodes
  let peakMessages = initial.messages
  let peakRedraws = 0
  let totalRedraws = 0
  for (let change = 1; change <= BOARD_CHANGES; change++) {
    const running = change % 2 === 1
    const tasks = [...board]
    tasks[0] = {
      ...tasks[0], status: running ? 'In progress' : 'Backlog', updatedAt: START + change,
      agentId: running ? sparky.id : builder.id,
    }
    rowDraws.mockClear()
    // Flush every update individually so React cannot batch the board changes.
    await act(async () => root.render(render(tasks)))
    expect(readBoardUpdate(), `${view} received board change ${change}`).toContain(boardText(running))
    const { nodes, messages } = measureView()
    peakNodes = Math.max(peakNodes, nodes)
    peakMessages = Math.max(peakMessages, messages)
    peakRedraws = Math.max(peakRedraws, rowDraws.mock.calls.length)
    totalRedraws += rowDraws.mock.calls.length
  }

  expect.soft(peakNodes, `${view} page nodes across ${BOARD_CHANGES} changes (initial ${initial.nodes})`)
    .toBeLessThanOrEqual(initial.nodes)
  expect.soft(peakMessages, `${view} drawn messages (initial ${initial.messages}, page nodes ${initial.nodes} to ${peakNodes})`)
    .toBeLessThanOrEqual(DRAW_LIMIT)
  expect.soft(totalRedraws, `${view} settled message redraws across ${BOARD_CHANGES} changes (peak ${peakRedraws} per change)`)
    .toBe(0)
}

it('keeps the long Sparky transcript bounded and settled across board changes', async () => {
  vi.stubGlobal('runtimeLifecycle', {})
  vi.stubGlobal('perkos', {
    projects: { sparky: { history: async () => sparkyHistory } },
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => noop,
  })

  await checkBoardChanges('Sparky PM',
    tasks => <SparkyPanel project={project} sparky={sparky} tasks={tasks} computers={1} onNotice={() => {}} onRead={() => {}} />,
    () => container.querySelector('.sparky-presence-line')?.textContent,
    running => `${Number(running)} ${running ? 'task' : 'tasks'} running`,
  )
}, 30_000)

it('keeps the long project chat bounded and settled across board changes', async () => {
  await checkBoardChanges('Project Chat',
    tasks => <ProjectChat project={project} sparky={sparky} team={team} tasks={tasks} work={[]} history={history}
      answering={() => false} onSpeaker={noop} onSend={noop} onCleared={noop} />,
    () => container.querySelector('.room-pick-count')?.textContent,
    running => String(BOARD_SIZE - Number(running)),
  )
}, 30_000)
