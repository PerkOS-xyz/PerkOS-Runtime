// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'
import { categoryHue } from '../src/renderer/src/knowledge/categories'

const scope = { id: 'project:p', kind: 'project', label: 'Launch' }
const globalScope = { id: 'global', kind: 'global', label: 'Global' }
const note = { id: 'plan', scopeId: scope.id, title: 'Launch plan', category: 'Decisions', excerpt: 'Pick a date', body: 'Launch on Monday.', path: 'plan.md', updatedAt: 0 }
let root, container, context, circles, read

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const methods = ['setTransform', 'clearRect', 'translate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'setLineDash', 'drawImage', 'save', 'restore']
  context = Object.fromEntries(methods.map(name => [name, vi.fn()]))
  context.createLinearGradient = () => ({ addColorStop: vi.fn() })
  circles = []
  context.clearRect.mockImplementation(() => { circles = [] })
  context.arc = (x, y, radius) => { circles.push({ x, y, radius }) }
  context.fill = vi.fn(() => context.fillStyle)
  context.stroke = vi.fn(() => [context.strokeStyle, context.lineWidth])
  context.fillText = vi.fn((text) => [text, context.font, context.fillStyle])
  context.strokeText = vi.fn((text) => [text, context.strokeStyle])
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(460)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  for (const [name, value] of Object.entries({
    '--knowledge-category-sl': '70%, 60%', '--line-ink-10': '#112233',
    '--line-ink-40': '#334455', '--graph-label-outline': '#000',
    '--graph-text': '#eee', '--graph-brain-text': '#fff',
  })) document.documentElement.style.setProperty(name, value)
  read = vi.fn(async () => note)
  window.perkos = {
    knowledge: {
      notes: async id => id === scope.id ? [note] : [],
      scopes: async () => [scope],
      overview: async () => '',
      read,
    },
    onEvent: () => () => {},
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('style')
  delete HTMLDialogElement.prototype.showModal
  delete window.perkos
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function show(props) {
  await act(async () => root.render(<KnowledgeView {...props} />))
  const canvas = container.querySelector('canvas')
  canvas.setPointerCapture = vi.fn()
  return canvas
}

function pointer(canvas, type, { x, y }) {
  const event = new MouseEvent(type, { bubbles: true, clientX: 230 + x, clientY: 160 + y })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  canvas.dispatchEvent(event)
}

const notePosition = () => circles.find(circle => circle.radius === 2.4)

it('keeps the existing shapes, theme colors, link styles and label styling', async () => {
  const canvas = await show({ scope: globalScope, onBrowse: () => {} })
  const color = alpha => `hsla(${categoryHue(note.category)}, 70%, 60%, ${alpha})`
  expect(canvas.closest('.home-card').querySelector('h2').textContent).toBe('Knowledge graph')
  expect(canvas.closest('.home-card').querySelector('[aria-label="Maximize Knowledge graph"]')).not.toBeNull()
  expect(canvas.closest('.brain').dataset.shown).toBe('true')
  expect(context.fill.mock.results.map(result => result.value)).toEqual(expect.arrayContaining([color(0.9), color(0.72)]))
  expect(context.setLineDash).toHaveBeenCalledWith([3, 3])
  expect(context.stroke.mock.results.map(result => result.value)).toEqual(expect.arrayContaining([['#112233', 0.7], ['#112233', 1.1]]))
  expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
    ['Decisions · 1', "500 10.5px 'IBM Plex Mono', monospace", color(1)],
  )
  expect(context.strokeText.mock.results.map(result => result.value)).toContainEqual(['Decisions · 1', '#000'])
  expect(context.fillText.mock.calls.some(([text]) => text === note.title)).toBe(false)
  act(() => pointer(canvas, 'pointermove', notePosition()))
  expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
    [note.title, "500 9px 'IBM Plex Mono', monospace", '#eee'],
  )
  expect(context.stroke.mock.results.map(result => result.value)).toContainEqual(['#334455', 0.7])
})

it('rotates on a mouse drag and opens a project note at its new position on click', async () => {
  const canvas = await show({ scope: globalScope, onBrowse: () => {} })
  const start = notePosition()
  const end = { x: start.x + 65, y: start.y + 45 }
  act(() => {
    pointer(canvas, 'pointerdown', start)
    pointer(canvas, 'pointermove', end)
  })
  expect(canvas.style.cursor).toBe('grabbing')
  const turned = notePosition()
  expect(turned.x).not.toBeCloseTo(start.x)
  expect(turned.y).not.toBeCloseTo(start.y)
  act(() => pointer(canvas, 'pointerup', end))
  expect(read).not.toHaveBeenCalled()
  await act(async () => {
    pointer(canvas, 'pointerdown', turned)
    pointer(canvas, 'pointerup', turned)
  })
  expect(read).toHaveBeenCalledExactlyOnceWith(scope.id, note.id)
  expect(container.querySelector('.home-card .kn-note h3').textContent).toBe(note.title)
  expect(container.querySelector('.kn-note-body').textContent).toContain(note.body)
})

it('offers Browse knowledge and opens the detailed graph with Maximize', async () => {
  const onBrowse = vi.fn()
  const canvas = await show({ scope: globalScope, onBrowse })
  const card = canvas.closest('.home-card')
  expect(card.querySelector('dialog')).toBeNull()
  act(() => [...card.querySelectorAll('button')].find(button => button.textContent === 'Browse knowledge').click())
  expect(onBrowse).toHaveBeenCalledOnce()
  await act(async () => card.querySelector('[aria-label="Maximize Knowledge graph"]').click())
  expect(card.querySelector('dialog[open] canvas')).not.toBeNull()
  expect(card.querySelector('dialog .kn-card')).not.toBeNull()
})
