// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'

vi.mock('../src/renderer/src/knowledge/BrainGraph', () => ({ BrainGraph: () => <i data-brain /> }))

const project = { id: 'project:launch', kind: 'project', label: 'Launch' }
const global = { id: 'global', kind: 'global', label: 'Global' }
const note = (id, title, fields = {}) => ({
  id, title, scopeId: project.id, category: 'Learned', path: `${id}.md`,
  updatedAt: Date.now(), excerpt: '', body: '', ...fields,
})
const ref = ({ scopeId, id }) => ({ scopeId, id })
const menu = note('menu', 'Menu')
const setup = note('setup', 'Set up ordering', { related: [] })
const checklist = note('checklist', 'Opening checklist')
const guide = note('menu', 'Shared guide', { scopeId: global.id, body: 'The shared version.' })
const source = note('source', 'Launch notes', {
  body: 'Read [[Menu]] and [[Shared guide|the guide]].',
  links: [ref(menu), ref(guide)],
  related: [ref(setup)],
  backlinks: [ref(checklist)],
})
const notes = [source, menu, setup, checklist, guide]

let container
let root
let read

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  read = vi.fn(async (scopeId, id) => notes.find(note => note.scopeId === scopeId && note.id === id))
  window.perkos = {
    knowledge: {
      notes: async scopeId => notes.filter(note => note.scopeId === scopeId),
      scopes: async () => [global, project],
      overview: async () => '',
      read,
    },
    onEvent: () => () => {},
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<KnowledgeView scope={project} />))
  await click('List')
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.perkos
  vi.unstubAllGlobals()
})

const click = async label => {
  const button = [...container.querySelectorAll('button')].find(item =>
    (item.querySelector('.kn-row-title') ?? item).textContent.trim() === label)
  expect(button).toBeDefined()
  await act(async () => button.click())
}

const groups = () => Object.fromEntries([...container.querySelectorAll('.kn-note-links')].map(section => [
  section.querySelector('h4').textContent,
  [...section.querySelectorAll('button .kn-row-title')].map(title => title.textContent),
]))

it('shows plain wiki link text and renders only populated relationship lists', async () => {
  await click(source.title)
  expect(container.querySelector('.kn-note-body').textContent).toBe('Read Menu and the guide.')
  expect(groups()).toEqual({
    Links: ['Menu', 'Shared guide'],
    'Related tasks': ['Set up ordering'],
    'Linked from': ['Opening checklist'],
  })

  await click('Set up ordering')
  expect(read).toHaveBeenLastCalledWith(project.id, setup.id)
  expect(container.querySelector('.kn-note h3').textContent).toBe(setup.title)
  expect(groups()).toEqual({})
})

it('shows the scope label and opens a cross-scope entry in its own scope', async () => {
  await click(source.title)
  const entry = [...container.querySelectorAll('.kn-note-links button')]
    .find(button => button.querySelector('.kn-row-title').textContent === guide.title)
  expect(entry.querySelector('.kn-row-meta').textContent).toBe(global.label)
  await act(async () => entry.click())
  expect(read).toHaveBeenLastCalledWith(global.id, guide.id)
  expect(container.querySelector('.kn-note h3').textContent).toBe(guide.title)
  expect(container.querySelector('.kn-note-body').textContent).toBe(guide.body)
})

it('shows where a synced note came from and accepts the version the person opened', async () => {
  const computer = { id: 'studio', name: 'Studio Mac' }
  const pending = { ...source, review: { computer, pendingRevision: 'shown-revision' } }
  read.mockResolvedValueOnce(pending)
  const accept = vi.fn().mockResolvedValue({ ...pending, review: { computer } })
  window.perkos.knowledge.accept = accept
  await click(source.title)
  expect(container.querySelector('.kn-note').textContent).toContain('Synced from Studio Mac')
  expect(container.querySelector('.kn-note').textContent).toContain('quoted information')
  await click('Accept note')
  expect(accept).toHaveBeenCalledWith(project.id, source.id, 'shown-revision')
  expect(container.querySelector('.kn-note').textContent).toContain('Synced from Studio Mac')
  expect(container.querySelector('.kn-note').textContent).not.toContain('Accept note')
})
