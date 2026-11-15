// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KnowledgeView } from '../src/renderer/src/knowledge/KnowledgeView'

vi.mock('../src/renderer/src/knowledge/BrainGraph', () => ({ BrainGraph: () => <i data-brain /> }))

let root
let container
let write
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  write = vi.fn()
  window.perkos = {
    knowledge: { notes: async () => [], overview: async () => '', scopes: async () => [], write, remove: vi.fn(), open: vi.fn(async () => {}) },
    onEvent: () => () => {},
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

const button = label => [...container.querySelectorAll('button')].find(each => each.textContent.trim() === label)
const show = async scope => { await act(async () => { root.render(<KnowledgeView scope={scope} />) }); await act(async () => {}) }

it('shows what Sparky is told about the app, as it is, with nothing to change', async () => {
  await show({ id: 'global', kind: 'global', label: 'Global' })
  await act(async () => { button('About PerkOS').click() })
  const about = container.querySelector('.kn-about')
  expect(about.querySelector('h3').textContent).toBe('About PerkOS')
  expect(about.querySelector('.kn-note-meta').textContent).toContain('Read only')
  // The whole handbook, in the words Sparky gets, without the words that only choose a section.
  expect(about.textContent).toContain('You are inside PerkOS Runtime')
  expect(about.textContent).toContain('Projects and the board')
  expect(about.textContent).toContain('The PerkOS account and PerkOS Cloud')
  expect(about.textContent).not.toContain('Topics:')
  // It is not a note: nothing edits it, deletes it or saves it.
  expect(button('Edit')).toBeUndefined()
  expect(button('Delete')).toBeUndefined()
  await act(async () => { button('All notes').click() })
  expect(container.querySelector('.kn-about')).toBeNull()
  expect(write).not.toHaveBeenCalled()
})

it('gives way to a new note, and is offered with the Global knowledge only', async () => {
  await show({ id: 'global', kind: 'global', label: 'Global' })
  await act(async () => { button('About PerkOS').click() })
  await act(async () => { button('New note').click() })
  expect(container.querySelector('.kn-about')).toBeNull()
  expect(container.querySelector('#kn-body')).not.toBeNull()
  // A project's knowledge is that project's: the handbook is about the app.
  await show({ id: 'project:p', kind: 'project', label: 'Launch day' })
  expect(button('About PerkOS')).toBeUndefined()
  expect(container.querySelector('.kn-about')).toBeNull()
})
