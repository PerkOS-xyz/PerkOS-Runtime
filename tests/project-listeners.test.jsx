// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({
  STATUSES: ['Backlog', 'In progress', 'Review', 'Done'],
  TaskDialog: ({ task }) => <div role="dialog">{task.name}</div>,
}))

const noop = () => {}
const project = { id: 'shop', name: 'Coffee shop', goal: 'Sell beans' }
const task = { id: 'task', projectId: 'shop', name: 'Count beans', code: 'SHOP-1', status: 'Backlog', prompt: 'Count beans.', createdAt: 1 }
const crews = [
  { nodeId: 'remote', name: 'Remote', local: false, agents: [{ id: 'remote-agent', name: 'Remote agent' }] },
  { nodeId: 'studio', name: 'Studio', local: true, agents: [{ id: 'codex', name: 'Codex' }, { id: 'riley', name: 'Riley' }] },
]
const rule = 'When event is "invoice.paid" and environment is "production"'
const draft = { name: 'Invoices', source: { kind: 'local-webhook' }, rule, action: { kind: 'board-task', agentId: 'riley', prompt: 'Review the invoice.' } }
const url = 'http://127.0.0.1:9876/webhook'
let host, root, api, saved, keyIssued, history

const render = (shown = project, onDevice = false) => act(async () => root.render(
  <OnDevice.Provider value={onDevice}><ProjectBoard project={shown} tasks={[task]} agents={[]} crews={crews} work={[]} onEdit={noop}
    desk={{ sparky: <div>Project chat</div> }} /></OnDevice.Provider>,
))
const tab = label => [...host.querySelectorAll('[role="tab"]')].find(node => node.textContent === label)
const panel = () => host.querySelector('[role="tabpanel"][aria-label="Listeners"]')
const button = label => [...panel().querySelectorAll('button')].find(node => node.textContent === label)
const click = node => act(async () => node.click())
const input = name => panel().querySelector('[name="' + name + '"]')
const enter = (name, value) => act(async () => {
  const node = input(name)
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
  node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: noop, removeEventListener: noop })))
  saved = undefined
  keyIssued = false
  history = []
  api = {
    coordination: { get: async () => ({ messages: [] }) },
    onEvent: () => noop,
    routines: { list: vi.fn(async () => []) },
    listeners: {
      list: vi.fn(async id => id === project.id && saved ? [saved] : []),
      save: vi.fn(async (projectId, draft) => saved = {
        ...draft, id: 'listener', projectId, enabled: false,
        source: draft.source.kind === 'email' ? { kind: 'email', inbox: { inboxId: draft.source.inboxId } } : draft.source,
      }),
      endpoint: vi.fn(async () => ({ url, keyIssued })),
      rotateKey: vi.fn(async () => {
        keyIssued = true
        return { url, keyIssued, key: 'one-time-secret' }
      }),
      test: vi.fn(async (projectId, listenerId, sample) => {
        const matched = saved.source.kind === 'email' ? sample.subject === 'Order ready' : sample.event === 'invoice.paid'
        const run = { id: 'test-' + history.length, projectId, listenerId, receivedAt: 2, outcome: { status: matched ? 'test-match' : 'test-no-match' } }
        history = [run, ...history]
        return { run, preview: matched ? { name: saved.name, ...saved.action,
          ...(saved.action.kind === 'wake-sparky' ? { fields: { event: sample.event } } : {}),
        } : undefined }
      }),
      log: vi.fn(async () => history),
      pause: vi.fn(async (_projectId, _id, paused) => saved = { ...saved, enabled: !paused }),
    },
    tasks: { create: vi.fn() },
  }
  vi.stubGlobal('perkos', api)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('switches between Board, Routines and desktop Listeners without carrying drafts across projects', async () => {
  await render()
  expect(tab('Routines').nextElementSibling).toBe(tab('Listeners'))
  await click(tab('Listeners'))
  expect(tab('Listeners').getAttribute('aria-selected')).toBe('true')
  expect(tab('Board').getAttribute('aria-selected')).toBe('false')
  expect(host.querySelector('.board-columns')).toBeNull()
  await click(button('New listener'))
  await enter('name', 'Private draft')
  await click(tab('Routines'))
  expect(panel()).toBeNull()
  expect(api.routines.list).toHaveBeenCalledWith('shop')
  await click(tab('Listeners'))
  expect(input('name')).toBeNull()
  await click(button('New listener'))
  await enter('name', 'Another draft')

  const other = { id: 'garden', name: 'Garden' }
  await render(other)
  expect(panel()).toBeNull()
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  await click(tab('Listeners'))
  expect(input('name')).toBeNull()
  expect(api.listeners.list).toHaveBeenLastCalledWith('garden')
  await render()
  expect(panel()).toBeNull()
  await render(project, true)
  expect(tab('Listeners')).toBeUndefined()
})

it('saves paused for a local agent, manages keys, previews tests, and opens a history task', async () => {
  await render()
  await click(tab('Listeners'))
  await click(button('New listener'))
  const source = input('source')
  const cloud = source.querySelector('[value="cloud-webhook"]')
  expect(source.value).toBe('local-webhook')
  expect(cloud.disabled).toBe(true)
  expect(cloud.textContent).toBe('Cloud webhook (unavailable)')
  expect(document.getElementById(source.getAttribute('aria-describedby')).textContent)
    .toContain('compatible PerkOS Cloud ingress and queue service connected through your account')
  expect([...input('agent').options].map(option => option.value)).toEqual(['', 'codex', 'riley'])
  await enter('rule', 'When customer is "secret"')
  expect(panel().querySelector('[role="alert"]').textContent).toContain('Supported fields')
  expect(button('Save paused').disabled).toBe(true)
  await enter('rule', rule)
  expect(panel().textContent).toContain('event equals "invoice.paid" and environment equals "production"')
  await enter('name', draft.name)
  await enter('agent', draft.action.agentId)
  await enter('prompt', draft.action.prompt)
  api.listeners.save.mockRejectedValueOnce(new Error('Could not save listener.'))
  await click(button('Save paused'))
  expect(panel().textContent).toContain('Could not save listener.')
  await click(button('Save paused'))
  expect(api.listeners.save).toHaveBeenLastCalledWith('shop', draft)
  expect(panel().textContent).toContain('Paused')
  expect(api.listeners.pause).not.toHaveBeenCalled()
  expect([...panel().querySelectorAll('input')].some(node => node.value === url)).toBe(true)

  await click(button('Issue signing key'))
  expect([...panel().querySelectorAll('input')].some(node => node.value === 'one-time-secret')).toBe(true)
  await click(tab('Board'))
  await click(tab('Listeners'))
  await click(button('Invoices'))
  expect([...panel().querySelectorAll('input')].some(node => node.value === 'one-time-secret')).toBe(false)
  await click(button('Rotate signing key'))
  expect(api.listeners.rotateKey).toHaveBeenCalledTimes(1)
  await click(button('Confirm key rotation'))
  expect(api.listeners.rotateKey).toHaveBeenCalledTimes(2)
  await click(button('Hide signing key'))
  expect([...panel().querySelectorAll('input')].some(node => node.value === 'one-time-secret')).toBe(false)

  await enter('sample', '{')
  await click(button('Test without dispatch'))
  expect(panel().textContent).toContain('Enter a valid JSON sample.')
  expect(api.listeners.test).not.toHaveBeenCalled()
  await enter('sample', '{"event":"invoice.paid","environment":"production"}')
  await click(button('Test without dispatch'))
  expect(api.listeners.test).toHaveBeenCalledWith('shop', 'listener', { event: 'invoice.paid', environment: 'production' })
  expect(panel().querySelector('[role="status"]').textContent).toContain('Review the invoice.')
  expect(api.tasks.create).not.toHaveBeenCalled()
  expect(api.listeners.pause).not.toHaveBeenCalled()
  await enter('sample', '{"event":"invoice.failed"}')
  await click(button('Test without dispatch'))
  expect(panel().querySelector('[role="status"]').textContent).toBe('Test did not match')

  api.listeners.pause.mockRejectedValueOnce(new Error('Agent unavailable.'))
  await click(button('Resume'))
  expect(panel().querySelector('[role="alert"]').textContent).toBe('Agent unavailable.')
  await click(button('Resume'))
  expect(api.listeners.pause).toHaveBeenLastCalledWith('shop', 'listener', false)
  await click(button('Pause'))
  expect(api.listeners.pause).toHaveBeenLastCalledWith('shop', 'listener', true)
  history = [{ id: 'live', receivedAt: 3, outcome: { status: 'handed-off', taskId: task.id } }, ...history]
  await click(button('Refresh history'))
  expect(panel().textContent).toContain('Task created')
  await click(button('SHOP-1'))
  expect(tab('Board').getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('[role="dialog"]').textContent).toBe('Count beans')
})

it('saves a Wake Sparky listener and shows its sample and note reference', async () => {
  await render()
  await click(tab('Listeners'))
  await click(button('New listener'))
  await enter('name', 'Invoices')
  await enter('rule', rule)
  await enter('action', 'wake-sparky')
  expect(input('agent')).toBeNull()
  await enter('prompt', 'Summarize the invoice event.')
  await click(button('Save paused'))
  expect(api.listeners.save).toHaveBeenCalledWith(project.id, {
    name: 'Invoices', source: { kind: 'local-webhook' }, rule,
    action: { kind: 'wake-sparky', prompt: 'Summarize the invoice event.' },
  })
  history = [{ id: 'run', receivedAt: 1, outcome: { status: 'sparky-woke', noteId: 'listener-wake-run' } }]
  await click(button('Test without dispatch'))
  expect(panel().querySelector('[role="status"]').textContent).toContain('Wake Sparky preview · Invoices')
  expect(panel().querySelector('pre').textContent).toContain('"event": "invoice.paid"')
  expect(panel().textContent).toContain('listener-wake-run')
})

it('renders GitHub rules and samples without local endpoint controls', async () => {
  saved = { ...draft, id: 'github', projectId: project.id, enabled: false, name: 'Pull requests',
    source: { kind: 'github', repository: 'octocat/hello-world' }, rule: 'event is "pull_request" and number is "42"' }
  await render()
  await click(tab('Listeners'))
  await click(button('Pull requests'))
  expect(panel().textContent).toContain('GitHub · octocat/hello-world')
  expect(panel().textContent).toContain('event equals "pull_request" and number equals "42"')
  expect(JSON.parse(input('sample').value)).toMatchObject({
    event: 'pull_request', payload: { action: 'opened', number: 42, pull_request: { number: 42 } },
  })
  expect(api.listeners.endpoint).not.toHaveBeenCalled()
  expect(button('Load endpoint')).toBeUndefined()
  await click(button('New listener'))
  await enter('source', 'github')
  expect(input('rule').placeholder).toContain('pull_request')
  await enter('rule', 'environment is "production"')
  expect(panel().querySelector('[role="alert"]').textContent).toContain('event, action, number')
})

it('sets up a provisioned email inbox and dry runs a sample without contacting it', async () => {
  await render()
  await click(tab('Listeners'))
  await click(button('New listener'))
  await enter('source', 'email')
  expect(panel().textContent).toContain('configured compatible provider and read-only credentials')
  expect(input('rule').placeholder).toContain('subject')
  await enter('name', 'Orders')
  await enter('inbox', 'orders-inbox')
  await enter('rule', 'subject is "Order ready"')
  await enter('agent', 'riley')
  await enter('prompt', 'Review the order.')
  await click(button('Save paused'))
  expect(api.listeners.save).toHaveBeenCalledWith('shop', {
    name: 'Orders', rule: 'subject is "Order ready"', source: { kind: 'email', inboxId: 'orders-inbox' },
    action: { kind: 'board-task', agentId: 'riley', prompt: 'Review the order.' },
  })
  expect(panel().textContent).toContain('Email · orders-inbox')
  expect(panel().textContent).toContain('skips messages already in the inbox')
  expect(api.listeners.endpoint).not.toHaveBeenCalled()
  expect(JSON.parse(input('sample').value)).toEqual(expect.objectContaining({ subject: 'Order ready' }))
  await click(button('Test without dispatch'))
  expect(panel().querySelector('[role="status"]').textContent).toContain('Review the order.')
  expect(api.tasks.create).not.toHaveBeenCalled()
  expect(api.listeners.pause).not.toHaveBeenCalled()
  await enter('sample', '{"subject":"Different subject"}')
  await click(button('Test without dispatch'))
  expect(panel().querySelector('[role="status"]').textContent).toBe('Test did not match')
})
