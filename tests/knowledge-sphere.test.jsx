// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as forces from 'd3-force-3d'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'
import { BrainGraph, layoutBrain } from '../src/renderer/src/knowledge/BrainGraph'
import sparkyHead from '../src/renderer/src/avatars/sparky-head.webp'

vi.mock('d3-force-3d', { spy: true })

const scope = { id: 'project:p', kind: 'project', label: 'Launch' }
const globalScope = { id: 'global', kind: 'global', label: 'Global' }
const note = { id: 'plan', scopeId: scope.id, title: 'Launch plan for the next release', category: 'Decisions', excerpt: 'Pick a date', body: 'Launch on Monday.', path: 'plan.md', updatedAt: 0 }
const noteLabel = 'Launch plan for the next …'
let root, container, context, circles, read

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const methods = ['setTransform', 'clearRect', 'translate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'roundRect', 'drawImage', 'save', 'restore']
  context = Object.fromEntries(methods.map(name => [name, vi.fn()]))
  context.createLinearGradient = () => ({ addColorStop: vi.fn() })
  circles = []
  context.clearRect.mockImplementation(() => { circles = [] })
  context.arc = (x, y, radius) => { circles.push({ x, y, radius }) }
  context.fill = vi.fn(() => [context.fillStyle, context.shadowBlur, context.globalAlpha])
  context.stroke = vi.fn(() => [context.strokeStyle, context.lineWidth])
  context.fillText = vi.fn((text) => [text, context.font, context.fillStyle])
  context.strokeText = vi.fn((text) => [text, context.strokeStyle])
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(460)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  for (const [name, value] of Object.entries({
    '--sparky': '#ff69b4', '--ember': '#ff9900', '--ember-soft': '#ffbbaa',
    '--text-muted': '#999', '--line-ink-10': '#112233', '--line-ink-28': '#334455',
    '--graph-label-outline': '#000', '--graph-text': '#eee', '--graph-business-text': '#fff',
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

const notePosition = () => circles.find(circle => circle.radius < 3)
const noteOpacity = () => context.fill.mock.results.map(result => result.value).findLast(([color]) => color === '#999')[2]

function categoryNotes(category, count) {
  return Array.from({ length: count }, (_, index) => ({ ...note, id: `${category}-${index}`, category }))
}

it('lays out reproducible 3D clusters around a fixed center within a unit radius', () => {
  const center = { scope: globalScope, notes: categoryNotes('Guides', 6) }
  const satellites = [{ scope, notes: [...categoryNotes('Decisions', 8), ...categoryNotes('Research', 10)] }]
  const { nodes, links } = layoutBrain(center, satellites)
  expect(layoutBrain(structuredClone(center), structuredClone(satellites))).toEqual({ nodes, links })
  expect(nodes[0]).toMatchObject({ kind: 'center', x: 0, y: 0, z: 0 })
  const distances = nodes.map(({ x, y, z }) => Math.hypot(x, y, z))
  expect(distances.every(distance => distance <= 1 + Number.EPSILON)).toBe(true)
  expect(Math.max(...distances)).toBeCloseTo(1)
  expect(distances.some(distance => distance > 0 && distance < 0.9)).toBe(true)
  const categories = nodes.filter(node => node.kind === 'category')
  for (const leaf of nodes.filter(node => node.kind === 'note')) {
    const distanceTo = category => Math.hypot(leaf.x - category.x, leaf.y - category.y, leaf.z - category.z)
    const parent = categories.find(category => category.id === links.find(link => link.target === leaf.id).source)
    for (const other of categories.filter(category => category !== parent)) {
      expect(distanceTo(parent)).toBeLessThan(distanceTo(other))
    }
  }
})

it('caps the drawn category radius and reuses a large layout until data changes', () => {
  const simulate = vi.mocked(forces.forceSimulation)
  simulate.mockClear()
  const center = { scope: globalScope, notes: categoryNotes('Decisions', 300) }
  const satellites = [{ scope, notes: [...categoryNotes('Guides', 200), ...categoryNotes('Research', 200)] }]
  const render = data => root.render(<BrainGraph center={data} satellites={satellites} onCategory={() => {}} onNote={() => {}} />)
  act(() => render(center))
  expect(context.roundRect).toHaveBeenCalled()
  for (const [, , width] of context.roundRect.mock.calls) expect(width).toBeLessThanOrEqual(9 * 1.8)
  expect(simulate).toHaveBeenCalledOnce()
  const canvas = container.querySelector('canvas')
  canvas.setPointerCapture = vi.fn()
  act(() => {
    pointer(canvas, 'pointerdown', { x: 0, y: 0 })
    pointer(canvas, 'pointermove', { x: 65, y: 45 })
    pointer(canvas, 'pointerup', { x: 65, y: 45 })
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
  })
  expect(context.scale).toHaveBeenLastCalledWith(Math.exp(0.2), Math.exp(0.2))
  act(() => render(structuredClone(center)))
  expect(simulate).toHaveBeenCalledOnce()
  act(() => render({ ...center, notes: center.notes.slice(1) }))
  expect(simulate).toHaveBeenCalledTimes(2)
})

it('draws the System map shapes, glow and labels with a legend and counts', async () => {
  const canvas = await show({ scope: globalScope, onBrowse: () => {} })
  const graph = canvas.closest('.brain')
  const legend = graph.querySelector('[aria-label="Knowledge graph legend"]')
  expect([...legend.children].map(item => item.textContent)).toEqual(['Sparky', 'Projects', 'Categories', 'Notes'])
  expect(graph.querySelector('.home-map-stats').textContent).toBe('1 project · 1 category · 1 note')
  expect(context.roundRect).toHaveBeenCalled()
  expect(context.closePath).toHaveBeenCalled()
  expect(context.fill.mock.results.map(result => result.value)).toEqual(expect.arrayContaining([
    ['rgb(from #ff69b4 r g b / 0.13333333333333333)', 36, 1],
    ['#ff9900', 10, expect.any(Number)],
    ['#999', 5, expect.any(Number)],
  ]))
  expect(context.stroke.mock.results.map(result => result.value)).toContainEqual(['#112233', 0.7])
  for (const [label, color] of [['Global', '#eee'], ['Launch', '#eee'], ['Decisions', '#fff']]) {
    expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
      [label, expect.stringContaining("'IBM Plex Mono', monospace"), color],
    )
    expect(context.strokeText.mock.results.map(result => result.value)).toContainEqual([label, '#000'])
  }
  expect(context.fillText.mock.calls.some(([text]) => text.startsWith('Launch plan'))).toBe(false)
  act(() => pointer(canvas, 'pointermove', notePosition()))
  expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
    [noteLabel, expect.stringContaining("'IBM Plex Mono', monospace"), '#eee'],
  )
  expect(context.strokeText.mock.results.map(result => result.value)).toContainEqual([noteLabel, '#000'])
  expect(context.stroke.mock.results.map(result => result.value)).toContainEqual(['#334455', 0.7])
  context.fillText.mockClear()
  act(() => {
    pointer(canvas, 'pointermove', { x: 220, y: 150 })
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000 }))
  })
  expect(context.fillText.mock.calls.some(([text]) => text.startsWith('Launch plan'))).toBe(false)
})

it('draws Sparky’s head at the center once the image loads', async () => {
  const face = new Image()
  vi.stubGlobal('Image', function () { return face })
  await show({ scope: globalScope, onBrowse: () => {} })
  expect(face.getAttribute('src')).toBe(sparkyHead)
  act(() => face.dispatchEvent(new Event('load')))
  expect(context.drawImage).toHaveBeenCalledWith(face, -18, -18, 36, 36)
})

it('omits absent kinds from the legend', () => {
  act(() => root.render(<BrainGraph center={{ scope: globalScope, notes: [] }} onCategory={() => {}} onNote={() => {}} />))
  const legend = container.querySelector('[aria-label="Knowledge graph legend"]')
  expect([...legend.children].map(item => item.textContent)).toEqual(['Sparky'])
  expect(container.querySelector('.home-map-stats').textContent).toBe('0 categories · 0 notes')
})

it('rotates on drag, zooms on wheel and opens a project note at its new position on click', async () => {
  const canvas = await show({ scope: globalScope, onBrowse: () => {} })
  const start = notePosition()
  const startOpacity = noteOpacity()
  const end = { x: start.x + 65, y: start.y + 45 }
  act(() => {
    pointer(canvas, 'pointerdown', start)
    pointer(canvas, 'pointermove', end)
  })
  expect(canvas.style.cursor).toBe('grabbing')
  const turned = notePosition()
  expect(turned.x).not.toBeCloseTo(start.x)
  expect(turned.y).not.toBeCloseTo(start.y)
  expect(turned.radius).not.toBeCloseTo(start.radius)
  expect(noteOpacity()).not.toBeCloseTo(startOpacity)
  act(() => pointer(canvas, 'pointerup', end))
  expect(read).not.toHaveBeenCalled()
  act(() => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })))
  const zoomed = { x: turned.x * Math.exp(0.2), y: turned.y * Math.exp(0.2) }
  await act(async () => {
    pointer(canvas, 'pointerdown', zoomed)
    pointer(canvas, 'pointerup', zoomed)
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
