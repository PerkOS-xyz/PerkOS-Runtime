// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BoardMotion, BoardCardMotion } from '../src/renderer/src/work/BoardMotion'

const preference = vi.hoisted(() => ({ reduced: false }))
vi.mock('motion/react', async () => {
  const { createElement } = await import('react')
  const element = (tag) => ({ layout, layoutId, transition, initial, animate, ...props }) => createElement(tag, { ...props, 'data-layout-id': layoutId, 'data-layout': String(layout) })
  return { MotionConfig: ({ children }) => children, LayoutGroup: ({ children }) => children, motion: { li: element('li'), span: element('span') }, useReducedMotion: () => preference.reduced }
})
let root
let container
let frames
let nextFrame
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  preference.reduced = false
  frames = new Map(); nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback) => { frames.set(++nextFrame, callback); return nextFrame })
  vi.stubGlobal('cancelAnimationFrame', (id) => frames.delete(id))
  container = document.createElement('div'); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals() })
function render(status = 'Backlog', extra = false, cycle = 'current', readOnly = false) {
  act(() => root.render(<BoardMotion key={cycle} readOnly={readOnly}><ul key={status}><BoardCardMotion id="task-1" status={status} index={0}>Task</BoardCardMotion>{extra && <BoardCardMotion id="task-2" status="Done" index={1}>New</BoardCardMotion>}</ul></BoardMotion>))
}
function settle() { act(() => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0)) }) }
it('keeps the shared layout ID across columns and glows only on arrival', () => {
  render()
  expect(container.querySelector('li')?.getAttribute('data-layout-id')).toBe('board-task-1')
  expect(container.querySelector('.board-arrival-glow')).toBeNull()
  settle(); render('In progress')
  expect(container.querySelector('li')?.getAttribute('data-layout-id')).toBe('board-task-1')
  const glow = container.querySelector('.board-arrival-glow')
  expect(glow).not.toBeNull()
  render('In progress')
  expect(container.querySelector('.board-arrival-glow')).toBe(glow)
})
it('glows for a new card after the first frame', () => {
  render(); settle(); render('Backlog', true)
  expect(container.querySelectorAll('.board-arrival-glow')).toHaveLength(1)
  expect(container.querySelector('li').querySelector('.board-arrival-glow')).toBeNull()
})
it('resets arrivals and positions when navigating cycles', () => {
  render(); settle(); render('Done', false, 'past', true)
  expect(container.querySelector('.board-arrival-glow')).toBeNull()
  expect(container.querySelector('li')?.hasAttribute('data-layout-id')).toBe(false)
  settle(); render('Backlog', false, 'current')
  expect(container.querySelector('.board-arrival-glow')).toBeNull()
})
it('renders neither layout movement nor glow with reduced motion', () => {
  preference.reduced = true
  render(); settle(); render('Done', true)
  expect(container.querySelector('.board-arrival-glow')).toBeNull()
  expect(container.querySelector('li')?.getAttribute('data-layout')).toBe('false')
})
