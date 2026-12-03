// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'
import { OnDevice } from '../src/renderer/src/remote/device'
import { RemoteProjectChat } from '../src/renderer/src/work/RemoteProjectChat'

const scope = { id: 'global', kind: 'global', label: 'Global' }
const projects = Array.from({ length: 6 }, (_, index) => ({
  id: `project:${index}`, kind: 'project', label: `Project ${index + 1}`,
}))
const now = new Date('2026-11-23T15:00:00Z').getTime()
const makeNote = (scopeId, index, minutes) => ({
  id: `${scopeId}-${index}`, scopeId, title: `${scopeId} note ${index}`, category: 'Guides',
  updatedAt: now - minutes * 60_000, path: 'note.md', excerpt: '', body: 'The full note.',
})
const notes = new Map(projects.map((project, index) => [
  project.id,
  Array.from({ length: index + 1 }, (_, noteIndex) => makeNote(project.id, noteIndex, index + noteIndex + 3)),
]))
notes.set(scope.id, [makeNote(scope.id, 0, 1), makeNote(scope.id, 1, 20)])
notes.get(projects[5].id)[0] = makeNote(projects[5].id, 0, 2)

let container, root, frames, onBrowse, labels, listeners

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(Date, 'now').mockReturnValue(now)
  labels = { scopes: { [projects[5].id]: 'trusted' }, notes: { [notes.get(scope.id)[0].id]: 'private' } }
  listeners = new Set()
  vi.stubGlobal('perkos', {
    knowledge: {
      scopes: async () => [scope, ...projects],
      notes: async id => notes.get(id),
      overview: async () => '',
      read: vi.fn(async (scopeId, id) => notes.get(scopeId).find(note => note.id === id)),
      privacy: vi.fn(async () => labels),
      setPrivacy: vi.fn(async (target, label) => {
        const key = target.kind === 'scope' ? 'scopes' : 'notes'
        labels = { ...labels, [key]: { ...labels[key], [target.id]: label } }
        return labels
      }),
    },
    onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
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
  HTMLDialogElement.prototype.close = function () {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  onBrowse = vi.fn()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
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
  const rows = () => [...container.querySelectorAll('[aria-label="Recently updated notes"] .ghost')]
  expect(rows().map(row => row.firstElementChild.textContent)).toEqual(recent.map(note => note.title))
  for (const [index, note] of recent.entries()) {
    await act(async () => rows()[index].click())
    expect(window.perkos.knowledge.read).toHaveBeenLastCalledWith(note.scopeId, note.id)
    expect(container.querySelector('.kn-note h3').textContent).toBe(note.title)
    expect(container.querySelector('.kn-note-body').textContent).toContain(note.body)
    act(() => container.querySelector('.kn-back').click())
  }
})

const chipTexts = selector => [...container.querySelectorAll(`${selector} .kn-privacy`)].map(chip => chip.textContent)
const click = async element => {
  expect(element).toBeTruthy()
  await act(async () => element.click())
}
const choose = async (selector, label) => {
  await click(container.querySelector(selector))
  await click([...container.querySelectorAll('.kn-privacy-options button')].find(button => button.firstChild.textContent === label))
}

it('shows all three effective labels on summarized notes and labels the project scopes', async () => {
  await act(async () => root.render(<KnowledgeView scope={scope} onBrowse={onBrowse} />))
  expect(chipTexts('.kn-summary-notes')).toEqual(['Private', 'Trusted', 'Open'])
  expect(chipTexts('.kn-summary-projects')).toEqual(['Trusted', 'Open', 'Open', 'Open', 'Open'])
})

it('sets the scope and note labels from the window and displays the stricter inherited label', async () => {
  await act(async () => root.render(<KnowledgeView scope={scope} />))
  await choose('.kn-head button.kn-privacy', 'Trusted')
  expect(window.perkos.knowledge.setPrivacy).toHaveBeenLastCalledWith({ kind: 'scope', id: scope.id }, 'trusted')
  expect(chipTexts('.kn-head')).toEqual(['Trusted'])
  await click([...container.querySelectorAll('.kn-mode button')].find(button => button.textContent === 'List'))
  expect(chipTexts('.kn-list')).toEqual(['Private', 'Trusted'])
  await click(container.querySelector('.kn-list .kn-row'))
  await choose('.kn-note button.kn-privacy', 'Open')
  expect(window.perkos.knowledge.setPrivacy).toHaveBeenLastCalledWith({ kind: 'note', id: notes.get(scope.id)[0].id }, 'open')
  expect(chipTexts('.kn-note')).toEqual(['Trusted'])
  await click(container.querySelector('.kn-note button.kn-privacy'))
  expect(container.querySelector('.kn-privacy-dialog .dialog-lead').textContent).toContain('An enclosing scope requires Trusted.')
})

it('shows a Private sync refusal on the receiving computer before the scope becomes Private', async () => {
  const project = projects[0]
  const view = { label: 'open', computers: [], revoked: [], removed: [], failures: [] }
  window.perkos.nodes = { call: vi.fn(async () => ({ ...view })) }
  await act(async () => root.render(<KnowledgeView scope={project} />))
  expect(container.querySelector('[role="alert"]')).toBeNull()
  const refresh = async () => act(async () => {
    for (const listener of listeners) listener({ type: 'knowledge', scopeId: project.id })
  })
  const message = 'Private sync with Studio was refused. This computer has no system keychain for Private sync.'
  view.failures = [{ id: 'studio', message }]
  await refresh()
  expect(container.querySelector('[role="alert"]').textContent).toBe(message)
  view.failures = []
  await refresh()
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

it('updates the labels on a paired phone and gives the reason they are read-only', async () => {
  await act(async () => root.render(<OnDevice.Provider value><KnowledgeView scope={scope} onBrowse={onBrowse} /></OnDevice.Provider>))
  expect(chipTexts('.kn-summary-notes')).toEqual(['Private', 'Trusted', 'Open'])
  expect(container.querySelector('.kn-privacy-reason').textContent).toContain('on the computer itself')
  expect(container.querySelector('button.kn-privacy')).toBeNull()
  act(() => {
    for (const listener of listeners) listener({ type: 'knowledge/privacy', privacy: { scopes: { global: 'trusted' }, notes: {} } })
  })
  expect(chipTexts('.kn-summary-notes')).toEqual(['Trusted', 'Open', 'Open'])
  expect(window.perkos.knowledge.setPrivacy).not.toHaveBeenCalled()
})

it('shows the linked computer’s scope and note labels in read-only Knowledge', async () => {
  const project = projects[0]
  const note = notes.get(project.id)[0]
  const node = { id: 'studio', name: 'Studio', state: 'online' }
  let shared = true
  let remoteLabel = 'private'
  window.perkos.nodes = { call: vi.fn(async (_id, method) => {
    if (method === 'knowledge.scopes') return shared ? [{ ...project, privacyLabel: 'trusted' }] : []
    if (method === 'knowledge.notes') {
      if (!shared) throw new Error('This project is no longer shared.')
      return [{ ...note, privacyLabel: remoteLabel }]
    }
    if (method === 'knowledge.read') return { ...note, privacyLabel: remoteLabel }
    if (method === 'knowledge.overview') return ''
    return []
  }) }
  await act(async () => root.render(<RemoteProjectChat node={node} projectId="0" projectName={project.label} />))
  await click([...container.querySelectorAll('button')].find(button => button.textContent === 'Knowledge'))
  expect(chipTexts('.kn-head')).toEqual(['Trusted'])
  expect(chipTexts('.kn-facts')).toEqual(['Private'])
  expect(container.querySelector('.kn-privacy-reason').textContent).toContain('on Studio')
  await click(container.querySelector('.kn-fact-row'))
  expect(chipTexts('.kn-note')).toEqual(['Private'])
  expect(container.querySelector('button.kn-privacy')).toBeNull()
  expect(window.perkos.nodes.call).toHaveBeenCalledWith(node.id, 'knowledge.notes', [project.id, true])
  expect(window.perkos.nodes.call).toHaveBeenCalledWith(node.id, 'knowledge.read', [project.id, note.id, true])
  expect(window.perkos.knowledge.read).not.toHaveBeenCalled()
  expect(window.perkos.knowledge.setPrivacy).not.toHaveBeenCalled()
  remoteLabel = 'trusted'
  await act(async () => {
    for (const listener of listeners) listener({ type: 'node/event', nodeId: node.id, event: { type: 'knowledge', scopeId: project.id } })
  })
  expect(chipTexts('.kn-note')).toEqual(['Trusted'])
  shared = false
  await act(async () => {
    for (const listener of listeners) listener({ type: 'node/reset', nodeId: node.id, sharingChanged: true })
  })
  expect(container.querySelector('.kn-note')).toBeNull()
  expect(chipTexts('.kn-head')).toEqual(['Unavailable'])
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
  const [note] = notes.get(scope.id)
  window.perkos.knowledge.privacy.mockResolvedValue({ scopes: {}, notes: { [note.id]: 'private' } })
  await act(async () => root.render(<KnowledgeView scope={scope} onBrowse={onBrowse} />))
  const recentNotes = () => [...container.querySelectorAll('[aria-label="Recently updated notes"] button')]
    .filter(button => !button.classList.contains('kn-privacy'))
  const message = 'Private · Stays on this computer.'
  await act(async () => recentNotes()[0].click())
  expect(container.querySelector('.kn-note').textContent).toContain(message)

  const update = privacy => act(() => {
    for (const listener of listeners) listener({ type: 'knowledge/privacy', privacy })
  })
  update({ scopes: {}, notes: { [note.id]: 'open' } })
  expect(container.querySelector('.kn-note').textContent).not.toContain(message)
  update({ scopes: { global: 'private' }, notes: { [note.id]: 'open' } })
  expect(container.querySelector('.kn-note').textContent).toContain(message)

  act(() => container.querySelector('.kn-back').click())
  await act(async () => recentNotes()[1].click())
  expect(container.querySelector('.kn-note').textContent).not.toContain(message)
})
