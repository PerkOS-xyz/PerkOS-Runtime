// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'

const scope = { id: 'global', kind: 'global', label: 'Global' }
const projects = Array.from({ length: 6 }, (_, index) => ({
  id: `project:${index}`, kind: 'project', label: `Project ${index + 1}`,
}))
const now = new Date('2026-11-23T15:00:00Z').getTime()
const makeNote = (scopeId, index, minutes) => ({
  id: String(index), scopeId, title: `${scopeId} note ${index}`, category: 'Guides',
  updatedAt: now - minutes * 60_000, path: 'note.md', excerpt: '', body: 'The full note.',
})
const notes = new Map(projects.map((project, index) => [
  project.id,
  Array.from({ length: index + 1 }, (_, noteIndex) => makeNote(project.id, noteIndex, index + noteIndex + 3)),
]))
notes.set(scope.id, [makeNote(scope.id, 0, 1), makeNote(scope.id, 1, 20)])
notes.get(projects[5].id)[0] = makeNote(projects[5].id, 0, 2)

let container, root, frames, onBrowse, listeners

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(Date, 'now').mockReturnValue(now)
  listeners = new Set()
  vi.stubGlobal('perkos', {
    knowledge: {
      scopes: async () => [scope, ...projects],
      notes: async id => notes.get(id),
      overview: async () => '',
      read: vi.fn(async (scopeId, id) => notes.get(scopeId).find(note => note.id === id)),
      privacy: vi.fn(async () => ({ scopes: {}, notes: {} })),
    },
    onEvent: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
  frames = new Map()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    if (!frames.has(this)) {
      const methods = ['setTransform', 'translate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath',
        'roundRect', 'save', 'restore', 'arc', 'fill', 'stroke', 'fillText', 'strokeText']
      const frame = Object.fromEntries(methods.map(name => [name, vi.fn()]))
      frame.clearRect = () => methods.forEach(name => frame[name].mockClear())
      frame.createLinearGradient = () => ({ addColorStop() {} })
      frame.measureText = text => ({ width: text.length * 6 })
      frames.set(this, frame)
    }
    return frames.get(this)
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  onBrowse = vi.fn()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete HTMLDialogElement.prototype.showModal
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('summarizes the total and latest update, ranks five projects, and opens the three most recently updated notes', async () => {
  await act(async () => root.render(<KnowledgeView scope={scope} onBrowse={onBrowse} />))
  expect(container.querySelector('.home-card > div > p').textContent).toBe('23 notes')
  expect(container.querySelector('.kn-summary > p').textContent).toBe('Last updated 1 min ago')
  const bars = [...container.querySelectorAll('[aria-label="Top projects by note count"] li')]
  expect(bars.map(row => [...row.children].slice(0, 2).map(cell => cell.textContent))).toEqual([
    ['Project 6', '6'], ['Project 5', '5'], ['Project 4', '4'], ['Project 3', '3'], ['Project 2', '2'],
  ])
  expect(bars.map(row => parseFloat(row.lastElementChild.style.getPropertyValue('--note-share'))))
    .toEqual([100, 5 / 6 * 100, 4 / 6 * 100, 50, 2 / 6 * 100])

  const recent = [notes.get(scope.id)[0], notes.get(projects[5].id)[0], notes.get(projects[0].id)[0]]
  const rows = () => [...container.querySelectorAll('[aria-label="Recently updated notes"] button')]
  expect(rows().map(row => row.firstElementChild.textContent)).toEqual(recent.map(note => note.title))
  for (const [index, note] of recent.entries()) {
    await act(async () => rows()[index].click())
    expect(window.perkos.knowledge.read).toHaveBeenLastCalledWith(note.scopeId, note.id)
    expect(container.querySelector('.kn-note h3').textContent).toBe(note.title)
    expect(container.querySelector('.kn-note-body').textContent).toContain(note.body)
    act(() => container.querySelector('.kn-back').click())
  }
})

it('draws only Sparky, projects and categories on Home and keeps Browse and the full maximized graph', async () => {
  await act(async () => root.render(<KnowledgeView scope={scope} onBrowse={onBrowse} />))
  const picture = container.querySelector('canvas[role="img"][aria-label="Sparky, projects and categories"]')
  const frame = frames.get(picture)
  expect(frame.arc).toHaveBeenCalledTimes(1)
  expect(frame.closePath).toHaveBeenCalledTimes(6)
  expect(frame.roundRect).toHaveBeenCalledTimes(7)
  expect(frame.fillText).toHaveBeenCalledWith('Sparky', 0, 18)
  expect(picture.style.cursor).toBe('')
  act(() => [...container.querySelectorAll('button')].find(button => button.textContent === 'Browse knowledge').click())
  expect(onBrowse).toHaveBeenCalledOnce()
  await act(async () => container.querySelector('[aria-label="Maximize Knowledge graph"]').click())
  const graph = container.querySelector('dialog[open] canvas')
  expect(graph.style.cursor).toBe('grab')
  expect(frames.get(graph).arc).toHaveBeenCalledTimes(24)
  expect(container.querySelector('dialog .kn-card')).not.toBeNull()
})

it('shows the local-only message for Private Global notes and updates it when labels change', async () => {
  window.perkos.knowledge.privacy.mockResolvedValue({ scopes: {}, notes: { '0': 'private' } })
  await act(async () => root.render(<KnowledgeView scope={scope} onBrowse={onBrowse} />))
  const recentNotes = () => container.querySelectorAll('[aria-label="Recently updated notes"] button')
  const message = 'Private · Stays on this computer.'
  await act(async () => recentNotes()[0].click())
  expect(container.querySelector('.kn-note').textContent).toContain(message)

  const update = privacy => act(() => {
    for (const listener of listeners) listener({ type: 'knowledge/privacy', privacy })
  })
  update({ scopes: {}, notes: { '0': 'open' } })
  expect(container.querySelector('.kn-note').textContent).not.toContain(message)
  update({ scopes: { global: 'private' }, notes: { '0': 'open' } })
  expect(container.querySelector('.kn-note').textContent).toContain(message)

  act(() => container.querySelector('.kn-back').click())
  await act(async () => recentNotes()[1].click())
  expect(container.querySelector('.kn-note').textContent).not.toContain(message)
})
