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
let root, container, context, circles, labels, read

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const methods = ['setTransform', 'clearRect', 'translate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'roundRect', 'drawImage', 'save', 'restore']
  context = Object.fromEntries(methods.map(name => [name, vi.fn()]))
  context.createLinearGradient = () => ({ addColorStop: vi.fn() })
  circles = []
  labels = []
  context.clearRect.mockImplementation(() => {
    circles = []
    labels = []
    context.stroke.mockClear()
  })
  context.arc = (x, y, radius) => { circles.push({ x, y, radius }) }
  context.fill = vi.fn(() => [context.fillStyle, context.shadowBlur, context.globalAlpha])
  context.stroke = vi.fn(() => [context.strokeStyle, context.lineWidth, context.globalAlpha])
  context.measureText = vi.fn(text => ({ width: text.length * 6 }))
  context.fillText = vi.fn((text, x, y) => {
    if (context.font.includes('IBM Plex Mono')) labels.push({ text, x, y, font: context.font })
    return [text, context.font, context.fillStyle]
  })
  context.strokeText = vi.fn((text) => [text, context.strokeStyle])
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(460)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 460, height: 320 })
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

function pointer(canvas, type, { x, y }, shiftKey = false) {
  const event = new MouseEvent(type, { bubbles: true, clientX: 230 + x, clientY: 160 + y, shiftKey })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  canvas.dispatchEvent(event)
}

function wheel(canvas, factor, { x = 0, y = 0 } = {}) {
  canvas.dispatchEvent(new WheelEvent('wheel', { clientX: 230 + x, clientY: 160 + y, deltaY: -Math.log(factor) / 0.002 }))
}

function screenPosition({ x, y }) {
  const [scale] = context.scale.mock.lastCall
  const [originX, originY] = context.translate.mock.lastCall
  return { x: originX - 230 + x * scale, y: originY - 160 + y * scale }
}

const notePosition = () => circles.find(circle => circle.radius < 3)
const noteOpacity = () => context.fill.mock.results.map(result => result.value).findLast(([color]) => color === '#999')[2]

function categoryNotes(category, count) {
  return Array.from({ length: count }, (_, index) => ({ ...note, id: `${category}-${index}`, category }))
}

const noteRef = ({ scopeId, id }) => ({ scopeId, id })

it('draws one line per visible note pair and pulls linked notes closer in 3D', () => {
  const first = { ...note, scopeId: globalScope.id }
  const second = { ...note, category: 'Guides' }
  const center = { scope: globalScope, notes: [first] }
  const satellites = [{ scope, notes: [second] }]
  const linkedCenter = {
    ...center,
    notes: [{ ...first, links: [noteRef(second), { scopeId: scope.id, id: 'missing' }] }],
  }
  const linkedSatellites = [{ scope, notes: [{ ...second, related: [noteRef(first)] }] }]
  const linked = layoutBrain(linkedCenter, linkedSatellites)
  expect(linked.links.filter(link => link.kind === 'related')).toEqual([
    { source: 'note:global:plan', target: 'note:project:p:plan', kind: 'related' },
  ])
  const distance = ({ nodes }) => {
    const [a, b] = nodes.filter(node => node.kind === 'note')
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
  }
  expect(distance(linked)).toBeLessThan(distance(layoutBrain(center, satellites)))
  act(() => root.render(<BrainGraph center={linkedCenter} satellites={linkedSatellites} onCategory={() => {}} onNote={() => {}} />))
  expect(context.stroke.mock.results.map(result => result.value).filter(([, width]) => width === 0.5))
    .toEqual([['#112233', 0.5, 0.75]])
})

it('lights direct neighbors and their line when hovering either endpoint', () => {
  const [first, second, unrelated] = categoryNotes('Guides', 3).map(item => ({ ...item, scopeId: globalScope.id }))
  first.related = [noteRef(second)]
  const center = { scope: globalScope, notes: [first, second, unrelated] }
  act(() => root.render(<BrainGraph center={center} onCategory={() => {}} onNote={() => {}} />))
  const canvas = container.querySelector('canvas')
  const dots = circles.filter(({ radius }) => radius <= 3)
  const linkedDots = dots.filter(({ radius }) => radius === 3)
  expect(linkedDots).toHaveLength(2)
  const dotOpacities = () => context.fill.mock.results.map(result => result.value)
    .filter(([color]) => color === '#999').slice(-3).map(([, , alpha]) => alpha)
  const initial = dotOpacities()
  for (const endpoint of linkedDots) {
    act(() => pointer(canvas, 'pointermove', endpoint))
    expect(dotOpacities()).toEqual(initial.map((alpha, index) => dots[index].radius === 3 ? alpha : alpha * 0.25))
    expect(context.stroke.mock.results.at(-1).value).toEqual(['#334455', 0.5, 1])
  }
})

it.each([[9, 4.2], [100, 6]])('draws a note with %i links at radius %s', (count, expectedRadius) => {
  const neighbors = categoryNotes('Guides', count).map(item => ({ ...item, scopeId: globalScope.id }))
  const first = { ...note, scopeId: globalScope.id, links: neighbors.map(noteRef) }
  const center = { scope: globalScope, notes: [first, ...neighbors] }
  act(() => root.render(<BrainGraph center={center} onCategory={() => {}} onNote={() => {}} />))
  expect(circles.filter(({ radius }) => radius > 3).map(({ radius }) => radius))
    .toContainEqual(expect.closeTo(expectedRadius))
})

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

it('caps the drawn category radius and reuses a large layout until data changes', async ({ onTestFinished }) => {
  const simulate = vi.mocked(forces.forceSimulation)
  simulate.mockClear()
  const { forceSimulation } = await vi.importActual('d3-force-3d')
  onTestFinished(() => { simulate.mockReset() })
  // One tick gives this rendering and cache test coordinates without settling the full graph.
  simulate.mockImplementation((positions, dimensions) => {
    const simulation = forceSimulation(positions, dimensions)
    const tick = simulation.tick
    simulation.tick = () => tick(1)
    return simulation
  })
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
  expect(context.stroke.mock.results.map(result => result.value)).toContainEqual(['#112233', 0.7, 1])
  for (const [label, color] of [['Global', '#eee'], ['Launch', '#eee'], ['Decisions', '#fff']]) {
    expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
      [label, expect.stringContaining("'IBM Plex Mono', monospace"), color],
    )
    expect(context.strokeText.mock.results.map(result => result.value)).toContainEqual([label, '#000'])
  }
  expect(context.fillText.mock.calls.some(([text]) => text.startsWith('Launch plan'))).toBe(false)
  act(() => pointer(canvas, 'pointermove', notePosition()))
  expect(context.fillText.mock.results.map(result => result.value)).toContainEqual(
    [note.title, expect.stringContaining("'IBM Plex Mono', monospace"), '#eee'],
  )
  expect(context.strokeText.mock.results.map(result => result.value)).toContainEqual([note.title, '#000'])
  expect(context.stroke.mock.results.map(result => result.value)).toContainEqual(['#334455', 0.7, 1])
})

it('anchors wheel zoom at the pointer, pans with Shift and resets the view on an empty double click', async () => {
  const canvas = await show({ scope: globalScope, onBrowse: () => {} })
  const start = notePosition()
  act(() => wheel(canvas, 3, start))
  expect(screenPosition(notePosition()).x).toBeCloseTo(start.x)
  expect(screenPosition(notePosition()).y).toBeCloseTo(start.y)
  act(() => wheel(canvas, 10, start))
  expect(context.scale).toHaveBeenLastCalledWith(12, 12)
  expect(screenPosition(notePosition()).x).toBeCloseTo(start.x)
  expect(screenPosition(notePosition()).y).toBeCloseTo(start.y)
  const end = { x: start.x + 34, y: start.y - 21 }
  act(() => {
    pointer(canvas, 'pointerdown', start, true)
    pointer(canvas, 'pointermove', end, true)
    pointer(canvas, 'pointerup', end, true)
  })
  expect(notePosition()).toEqual(start)
  expect(screenPosition(notePosition()).x).toBeCloseTo(end.x)
  expect(screenPosition(notePosition()).y).toBeCloseTo(end.y)
  expect(read).not.toHaveBeenCalled()
  act(() => pointer(canvas, 'dblclick', end))
  expect(context.scale).toHaveBeenLastCalledWith(12, 12)
  act(() => {
    pointer(canvas, 'pointerdown', { x: 0, y: 0 })
    pointer(canvas, 'pointermove', { x: 50, y: 25 })
    pointer(canvas, 'pointerup', { x: 50, y: 25 })
  })
  expect(notePosition()).not.toEqual(start)
  act(() => pointer(canvas, 'dblclick', { x: -220, y: -150 }))
  expect(context.scale).toHaveBeenLastCalledWith(1, 1)
  expect(context.translate).toHaveBeenLastCalledWith(230, 160)
  expect(notePosition()).toEqual(start)
})

it('prioritizes crowded labels and reveals note names at a constant screen size', () => {
  const notes = [...categoryNotes('Small', 1), ...categoryNotes('Larger', 2), ...categoryNotes('Rear', 1)]
    .map((item, index) => ({ ...item, title: `Note ${index}` }))
  // Put the category names and the first two note names close enough to collide.
  vi.mocked(forces.forceSimulation).mockImplementationOnce(positions => {
    const coordinates = {
      'cat:global:Small': [0.25, -0.2, 0],
      'cat:global:Larger': [0.27, -0.2, 0],
      'cat:global:Rear': [0, 0, -1],
      'note:global:Small-0': [-0.3, 0, 0],
      'note:global:Larger-0': [-0.25, 0, 0],
      'note:global:Larger-1': [0.3, 0.19, 0],
      'note:global:Rear-0': [0.1, 0.2, -0.4],
    }
    const simulation = { stop: () => simulation, force: () => simulation, tick: () => {
      for (const position of positions.slice(1)) [position.x, position.y, position.z] = coordinates[position.id]
    } }
    return simulation
  })
  act(() => root.render(<BrainGraph center={{ scope: globalScope, notes }} onCategory={() => {}} onNote={() => {}} />))
  const canvas = container.querySelector('canvas')
  const names = () => labels.map(({ text }) => text)
  expect(names()).toEqual(['Global', 'Larger'])
  const centerFont = labels[0].font
  const frontNote = circles.find(({ x, y }) => x < 0 && y === 0)
  act(() => pointer(canvas, 'pointermove', frontNote))
  expect(names().at(-1)).toBe('Note 0')
  const noteFont = labels.at(-1).font
  act(() => {
    pointer(canvas, 'pointermove', { x: -220, y: -150 })
    wheel(canvas, 3)
  })
  expect(names()).toEqual(['Global', 'Larger', 'Note 0', 'Note 2'])
  expect(labels[0].font).toBe(centerFont)
  expect(labels.find(({ text }) => text === 'Note 0').font).toBe(noteFont)
  const rearNote = circles.find(({ x, y }) => x > 0 && y > 0)
  act(() => pointer(canvas, 'pointermove', screenPosition(rearNote)))
  expect(names().at(-1)).toBe('Note 3')
  const centerLabel = labels.find(({ text }) => text === 'Global')
  expect(labels.at(-1).y).toBeGreaterThanOrEqual(centerLabel.y + 11 + 3.2)
  act(() => wheel(canvas, 1.01, screenPosition(rearNote)))
  expect(names().at(-1)).toBe('Note 3')
  act(() => pointer(canvas, 'pointermove', screenPosition({ x: 0.25 * 112, y: -0.2 * 112 })))
  expect(names().at(-1)).toBe('Small')
  expect(names()).not.toContain('Larger')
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
  act(() => wheel(canvas, Math.exp(0.2), { x: 30, y: 20 }))
  const zoomed = screenPosition(turned)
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
