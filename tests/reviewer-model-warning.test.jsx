// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reviewerModelWarning, supportsReview } from '../src/shared/review'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null, avatarImage: () => undefined }))
const { BotDialog } = await import('../src/renderer/src/BotDialog')

const WARNING = 'Hermes cannot review. A review runs with no commands and no file writes, which Hermes cannot promise. With this choice, finished tasks wait until a reviewer agent that can review takes them, or until you open each one and review it yourself.'
const runtime = (id, label) => ({ id, label, where: 'On this computer', state: 'ready', detail: '', models: [], local: true })
const RUNTIMES = [runtime('builtin', 'Built-in model'), runtime('claude-code', 'Claude Code'), runtime('hermes', 'Hermes'), runtime('grok', 'Grok')]

it('says what a reviewer on something that cannot review costs, and nothing for any other agent', () => {
  expect(reviewerModelWarning('reviewer', 'hermes', 'Hermes')).toBe(WARNING)
  // The role as a person may have typed it.
  expect(reviewerModelWarning(' Reviewer ', 'hermes', 'Hermes')).toBe(WARNING)
  // A builder on the same thing works: the limit is the review's, not the model's.
  expect(reviewerModelWarning('builder', 'hermes', 'Hermes')).toBeUndefined()
  // It follows the rule the work service gives reviews by, whatever that rule lists.
  for (const each of RUNTIMES) expect(reviewerModelWarning('reviewer', each.id, each.label) === undefined, each.id).toBe(supportsReview(each.id))
  expect(reviewerModelWarning('reviewer', 'something-new', 'Something new')).toContain('Something new cannot review.')
})

let container
let root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = {
    bots: { create: vi.fn(async draft => ({ id: 'b1', ...draft })), update: vi.fn(async (id, draft) => ({ id, ...draft })) },
    runtimes: { refresh: vi.fn(async () => {}) },
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos; vi.unstubAllGlobals() })

const show = async bot => { await act(async () => { root.render(<BotDialog bot={bot} runtimes={RUNTIMES} onClose={() => {}} onSaved={() => {}} />) }) }
const warning = () => container.querySelector('.field-warn')?.textContent
const choose = async (selector, value) => {
  const field = container.querySelector(selector)
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(field, value); field.dispatchEvent(new Event('change', { bubbles: true })) })
}
const role = name => [...container.querySelectorAll('button.role')].find(button => button.textContent.trim() === name)

it('warns in the agent form the moment a reviewer is put on something that cannot review, and stops when either changes', async () => {
  await show({ id: 'r1', name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '', createdAt: 1 })
  expect(warning()).toBeUndefined()
  await choose('#bot-runtime', 'hermes')
  expect(warning()).toBe(WARNING)
  // Said under the field it is about, and announced.
  expect(container.querySelector('.field-warn').closest('.field').querySelector('label').textContent).toBe('Runs on')
  expect(container.querySelector('.field-warn').getAttribute('role')).toBe('status')
  await choose('#bot-runtime', 'grok')
  expect(warning()).toBeUndefined()
  await choose('#bot-runtime', 'hermes')
  // The same model for a builder asks for no warning.
  await act(async () => { role('Builder').click() })
  expect(warning()).toBeUndefined()
  await act(async () => { role('Reviewer').click() })
  expect(warning()).toBe(WARNING)
  // A warning, not a refusal: the choice is the person's, and it saves.
  await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Save').click() })
  expect(window.perkos.bots.update).toHaveBeenCalledTimes(1)
  expect(window.perkos.bots.update.mock.calls[0][1]).toMatchObject({ role: 'reviewer', runtime: 'hermes' })
})

it('warns for an agent that is already a reviewer on it, and never for a new agent of another role', async () => {
  await show({ id: 'r1', name: 'Reviewer', role: 'reviewer', runtime: 'hermes', model: '', instructions: '', createdAt: 1 })
  expect(warning()).toBe(WARNING)
  act(() => root.unmount()); root = createRoot(container)
  await show(undefined)
  await choose('#bot-runtime', 'hermes')
  expect(warning()).toBeUndefined()
})

it('warns that Codex cannot review', () => { expect(reviewerModelWarning('reviewer', 'codex', 'Codex')).toBeDefined() })
