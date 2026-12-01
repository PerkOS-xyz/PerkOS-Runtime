// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FreeProviders } from '../src/renderer/src/settings/FreeProviders'
import { RuntimeSection } from '../src/renderer/src/settings/RuntimeSection'
import { SettingsView } from '../src/renderer/src/settings/SettingsView'
import { OnDevice } from '../src/renderer/src/remote/device'

let host, root, api

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api = {
    runtimes: { act: vi.fn().mockResolvedValue(undefined) },
    connections: {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    },
    openExternal: vi.fn().mockResolvedValue(undefined),
  }
  vi.stubGlobal('perkos', api)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const visibleButtons = element => [...element.querySelectorAll('button')]
  .filter(button => !button.closest('details:not([open])'))
const press = button => act(async () => button.click())

it.each([
  ['codex', 'unavailable', 'Not installed', [{ id: 'check', label: 'Check again' }], 'Check again'],
  ['codex', 'needs-setup', 'Signed out', [{ id: 'check', label: 'Check again' }, { id: 'login', label: 'Sign in', primary: true }], 'Sign in'],
  ['codex', 'needs-setup', 'Not connected', [{ id: 'connect', label: 'Connect Codex' }], 'Connect Codex'],
  ['codex', 'busy', 'Signing in', [{ id: 'open', label: 'Open the sign-in page', href: 'https://example.com/login', primary: true }, { id: 'cancel', label: 'Cancel' }], 'Open the sign-in page'],
  ['codex', 'ready', 'Ready', [{ id: 'test', label: 'Test connection' }, { id: 'disconnect', label: 'Disconnect' }], 'Test connection'],
  ['ollama', 'unavailable', 'Not installed', [{ id: 'install', label: 'Get Ollama', href: 'https://ollama.com/download' }], 'Get Ollama'],
  ['ollama', 'needs-setup', 'Stopped', [{ id: 'start', label: 'Start Ollama' }], 'Start Ollama'],
  ['ollama', 'needs-setup', 'No models installed', [{ id: 'pull', label: 'Download model' }], 'Download model'],
  ['ollama', 'busy', 'Downloading', [], 'Please wait', { label: 'Downloading', percent: 42 }],
  ['ollama', 'ready', 'Ready', [], 'No action available'],
])('shows one visible action for %s in state %s (%s)', async (id, state, words, actions, label, progress) => {
  const runtime = { id, label: id, state, progress, models: [], actions }
  await act(async () => root.render(<RuntimeSection id="runtime" title="Runtimes" lead="" runtimes={[runtime]} />))
  const card = host.querySelector('.card')
  expect(card.querySelector('.badge').textContent).toBe(words)
  const buttons = visibleButtons(card)
  expect(buttons.map(button => button.textContent)).toEqual([label])
  expect(buttons[0].disabled).toBe(actions.length === 0)
  const run = async (button, action) => {
    await press(button)
    if (action.href) expect(api.openExternal).toHaveBeenLastCalledWith(action.href)
    else expect(api.runtimes.act).toHaveBeenLastCalledWith(id, action.id)
  }
  if (actions.length > 0) await run(buttons[0], actions.find(action => action.label === label))
  if (actions.length > 1) {
    const details = card.querySelector('details')
    await act(async () => details.querySelector('summary').click())
    const secondary = actions.find(action => action.label !== label)
    expect(visibleButtons(details).map(button => button.textContent)).toEqual([secondary.label])
    await run(visibleButtons(details)[0], secondary)
  }
})

it.each([
  ['off', 'Not connected', 'Connect'],
  ['on', 'Connected', 'Disconnect'],
  ['error', 'Needs attention', 'Connect again'],
])('shows one visible action for a free provider in state %s', async (state, words, label) => {
  const item = { providerId: 'test', label: 'Test provider', state, section: 'free', method: 'none', models: [] }
  await act(async () => root.render(<FreeProviders connections={[item]} />))
  const card = host.querySelector('.conn-card')
  expect(card.querySelector('.conn-state').textContent).toBe(words)
  expect(visibleButtons(card).map(button => button.textContent)).toEqual([label])
  await press(visibleButtons(card)[0])
  if (state === 'on') expect(api.connections.disconnect).toHaveBeenCalledWith(item.providerId)
  else expect(api.connections.connect).toHaveBeenCalledWith(item.providerId, undefined)
  if (state === 'error') {
    const details = card.querySelector('details')
    await act(async () => details.querySelector('summary').click())
    expect(visibleButtons(details).map(button => button.textContent)).toEqual(['Disconnect'])
    await press(visibleButtons(details)[0])
    expect(api.connections.disconnect).toHaveBeenCalledWith(item.providerId)
  }
})

it('keeps the key entry flow for providers that need one', async () => {
  const item = { providerId: 'test', label: 'Test provider', state: 'off', section: 'free', method: 'key', keyUrl: 'https://example.com/key', models: [] }
  await act(async () => root.render(<FreeProviders connections={[item]} />))
  await press(visibleButtons(host)[0])
  const field = host.querySelector('input[type="password"]')
  expect(field.getAttribute('aria-label')).toBe('Test provider key')
  const submit = host.querySelector('button[type="submit"]')
  expect(submit.disabled).toBe(true)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'test-key')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(submit.disabled).toBe(false)
  await press(submit)
  expect(api.connections.connect).toHaveBeenCalledWith(item.providerId, 'test-key')
  expect(host.querySelector('form')).toBeNull()
})

it('shows the trusted routes and only offers changes at the window', async () => {
  const defaults = ['local', 'own-vendor']
  api.runtimes.refresh = vi.fn().mockResolvedValue(undefined)
  api.runtimes.trustedRoutes = vi.fn().mockResolvedValue(defaults)
  api.runtimes.setTrustedRoute = vi.fn().mockResolvedValue([...defaults, 'paid-api'])
  const noop = () => {}
  const render = onDevice => act(async () => root.render(<OnDevice.Provider value={onDevice}>
    <SettingsView tab="models" runtimes={[]} connections={[]} profile={{ name: 'Person', introduced: true }}
      onTab={noop} onProfile={noop} onRunSetup={noop} />
  </OnDevice.Provider>))
  await render(false)
  const switches = () => [...host.querySelectorAll('[aria-labelledby="trusted-routes-title"] [role="switch"]')]
  expect(switches().map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-checked')])).toEqual([
    ['Local', 'true'], ['Own subscription', 'true'], ['Paid API', 'false'], ['Free provider', 'false'],
  ])
  await press(switches()[2])
  expect(api.runtimes.setTrustedRoute).toHaveBeenCalledExactlyOnceWith('paid-api', true)
  expect(switches()[2].getAttribute('aria-checked')).toBe('true')
  await render(true)
  expect(switches().every(item => item.disabled)).toBe(true)
})
