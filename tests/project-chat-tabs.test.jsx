// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectChat } from '../src/renderer/src/work/ProjectChat'

vi.mock('../src/renderer/src/work/MergeTray', () => ({ MergeTray: () => null }))
vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: () => null }))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))

let root
let resize
let width = 250
let position = 0
const team = ['a', 'b', 'c'].map(id => ({ id, name: id, role: '' }))
const props = { project: { id: 'p', name: 'Project' }, team, tasks: [], work: [], answering: () => false, history: [], onSpeaker: vi.fn(), onSend: vi.fn(), onCleared: vi.fn() }

afterEach(() => {
  act(() => root?.unmount())
  delete HTMLElement.prototype.scrollLeft
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('tracks directional fades and clipped tab counts, reveals selection and handles resize', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resize = callback }
    observe() {}
    disconnect() {}
  })
  width = 250
  position = 0
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(410)
  Object.defineProperty(HTMLElement.prototype, 'scrollLeft', { configurable: true, get: () => position, set: value => { position = Math.max(0, Math.min(value, 410 - width)) } })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    const index = Array.from(this.parentElement?.children ?? []).indexOf(this)
    const left = this.getAttribute('role') === 'tab' ? 10 + index * 100 - position : 0
    const size = this.getAttribute('role') === 'tab' ? 90 : width
    return { left, right: left + size, width: size }
  })
  const container = document.createElement('div')
  root = createRoot(container)
  act(() => root.render(<ProjectChat {...props} />))
  const strip = container.querySelector('[role="tablist"]')
  expect(strip.dataset.fadeLeft).toBe('false')
  expect(strip.dataset.fadeRight).toBe('true')
  expect(container.querySelector('.room-tabs-after').textContent).toBe('2›')

  act(() => {
    position = 80
    strip.dispatchEvent(new Event('scroll'))
  })
  expect(position).toBe(80)
  expect(strip.dataset.fadeLeft).toBe('true')
  expect(container.querySelector('.room-tabs-before').textContent).toBe('‹1')
  expect(container.querySelector('.room-tabs-after').textContent).toBe('1›')

  act(() => root.render(<ProjectChat {...props} speaker="c" />))
  expect(position).toBe(160)
  expect(strip.dataset.fadeRight).toBe('false')
  expect(container.querySelector('.room-tabs-after')).toBeNull()
  const selected = strip.querySelector('[aria-selected="true"]').getBoundingClientRect()
  expect(selected.right).toBeLessThanOrEqual(width)

  act(() => { width = 150; resize() })
  expect(position).toBe(260)
  expect(strip.querySelector('[aria-selected="true"]').getBoundingClientRect().right).toBeLessThanOrEqual(width)
  act(() => root.render(<ProjectChat {...props} />))
  expect(position).toBe(0)
  expect(strip.dataset.fadeLeft).toBe('false')
  expect(strip.querySelector('[aria-selected="true"]').getBoundingClientRect().left).toBeGreaterThanOrEqual(0)

  act(() => { width = 500; position = 0; resize() })
  expect(strip.dataset.fadeLeft).toBe('false')
  expect(strip.dataset.fadeRight).toBe('false')
  expect(container.querySelector('.room-tabs-more')).toBeNull()
})
