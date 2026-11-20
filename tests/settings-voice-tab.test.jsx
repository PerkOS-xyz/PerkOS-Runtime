// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Stand in for sections that require their own settings fixtures.
vi.mock('../src/renderer/src/settings/AccountSection', () => ({ AccountSection: () => null }))
vi.mock('../src/renderer/src/settings/RuntimeSection', () => ({ RuntimeSection: ({ title }) => <section><h3>{title}</h3></section> }))
vi.mock('../src/renderer/src/settings/FreeProviders', () => ({ FreeProviders: () => null }))
vi.mock('../src/renderer/src/settings/UsageSection', () => ({ UsageSection: () => null }))
vi.mock('../src/renderer/src/settings/HealthSection', () => ({ HealthSection: () => null }))
vi.mock('../src/renderer/src/settings/DevicesSection', () => ({ DevicesSection: () => null }))
const { SettingsView } = await import('../src/renderer/src/settings/SettingsView')
const { UserMenu } = await import('../src/renderer/src/settings/UserMenu')

let container
let root
const onTab = vi.fn()
const setDailyHour = vi.fn(async value => value)
const setBuilderLimit = vi.fn(async value => value)
const keepLatest = vi.fn(async () => {})
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const settings = async tab => {
  await act(async () => { root.render(<SettingsView tab={tab} onTab={onTab} runtimes={[]} connections={[]} bots={[]} profile={{ name: 'Ana', introduced: true }} onProfile={() => {}} onRunSetup={() => {}} />) })
  await settle()
}
const tabs = () => [...container.querySelectorAll('.settings-tab')].map(tab => tab.textContent)
const headings = () => [...container.querySelectorAll('h3')].map(heading => heading.textContent)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTab.mockClear()
  setBuilderLimit.mockClear()
  setDailyHour.mockClear()
  keepLatest.mockClear()
  vi.stubGlobal('perkos', {
    reports: { dailyHour: async () => 18, setDailyHour },
    nodes: { builderLimit: async () => 'auto', setBuilderLimit, self: async () => ({ updatesSupported: true, keepLatest: true }), keepLatest },
    onEvent: () => () => {},
    router: { takes: async () => true },
    runtimes: { refresh: vi.fn(async () => {}) },
  })
  window.runtimeSpeech = { status: async () => ({ installed: true, bytes: 1, model: 'small', chosen: true, fits: 'small', models: [{ id: 'small', label: 'Small', about: 'For a computer with little memory.', credit: 'Made by one', bytes: 104_253_757, installed: true }] }) }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals() })

it('says updates are on in Settings and lets the person turn them off', async () => {
  await settings('models')
  const label = [...container.querySelectorAll('label')].find(label => label.textContent.includes('Keep this computer on the latest main'))
  expect(label.textContent).toContain('· On')
  const checkbox = label.querySelector('input')
  expect(checkbox.checked).toBe(true)
  await act(async () => { checkbox.click() })
  expect(keepLatest).toHaveBeenCalledExactlyOnceWith(false)
})

it('gives the voice its own tab in Settings, beside Models, and keeps it out of the models', async () => {
  await settings('models')
  expect(window.perkos.runtimes.refresh).toHaveBeenCalledOnce()
  expect(tabs()).toEqual(['Models', 'Voice', 'Usage', 'Health', 'Logs', 'Devices', 'Themes', 'Profile'])
  expect(headings()).toEqual(['On this computer', 'Your subscriptions'])
  await act(async () => { [...container.querySelectorAll('.settings-tab')].find(tab => tab.textContent === 'Voice').click() })
  expect(onTab).toHaveBeenCalledExactlyOnceWith('voice')
  await settings('voice')
  await settings('models')
  expect(window.perkos.runtimes.refresh).toHaveBeenCalledTimes(2)
  await settings('voice')
  // The model that hears, a test of the microphone, and the voice that answers.
  expect(headings()).toEqual(['Voice model', 'Test the microphone', 'Hear the voice'])
  expect(container.querySelector('.settings-tab[aria-current="true"]').textContent).toBe('Voice')
  expect(container.textContent).toContain('Ready. Made by one')
})

it('shows Auto and the eight computer-wide builder limits and saves the selected value', async () => {
  await settings('models')
  const select = [...container.querySelectorAll('label select')].find(field => field.labels[0].textContent.includes('Builder runs at once on this computer'))
  expect(select.labels[0].textContent).toContain('Builder runs at once on this computer')
  expect([...select.options].map(option => option.text)).toEqual(['Auto', '1', '2', '3', '4', '5', '6', '7', '8'])
  expect(select.value).toBe('auto')
  await act(async () => {
    select.value = '3'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(setBuilderLimit).toHaveBeenCalledExactlyOnceWith(3)
  expect(select.value).toBe('3')
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved. This computer now runs up to 3 builders at once.')

  await act(async () => {
    select.value = 'auto'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved. This computer now sets its builder limit automatically.')

  setBuilderLimit.mockRejectedValueOnce(new Error('Disk unavailable'))
  await act(async () => {
    select.value = '4'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(select.value).toBe('auto')
  expect(container.querySelector('[role="alert"]').textContent).toContain('Could not save the builder limit.')
  expect(container.textContent).not.toContain('Saved. This computer')
})

it('handles a failed model refresh when Settings opens', async () => {
  const error = new Error('Runtime unavailable')
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  window.perkos.runtimes.refresh.mockRejectedValueOnce(error)
  try {
    await settings('models')
    expect(report).toHaveBeenCalledWith(error)
  } finally {
    report.mockRestore()
  }
})

it('has no Voice tab where the window cannot hear, such as a paired phone', async () => {
  delete window.runtimeSpeech
  await settings('models')
  expect(tabs()).toEqual(['Models', 'Usage', 'Health', 'Logs', 'Devices', 'Themes', 'Profile'])
  // Were it ever opened on that tab, nothing of the voice would show there.
  await settings('voice')
  expect(headings()).not.toContain('Voice model')
  expect(headings()).not.toContain('Test the microphone')
})

it('opens Settings on Voice from the menu under the person\'s name, at the computer only', async () => {
  const onSettings = vi.fn()
  const menu = async () => {
    await act(async () => { root.render(<UserMenu profile={{ name: 'Ana' }} active={false} onSettings={onSettings} onRunSetup={() => {}} />) })
    await act(async () => { container.querySelector('.user-row').click() })
    return [...container.querySelectorAll('[role="menuitem"]')]
  }
  const items = await menu()
  expect(items.map(item => item.textContent)).toEqual(['Models', 'Voice', 'Health', 'Devices', 'Profile', 'Run setup again'])
  await act(async () => { items[1].click() })
  expect(onSettings).toHaveBeenCalledExactlyOnceWith('voice')
  act(() => root.unmount()); root = createRoot(container)
  delete window.runtimeSpeech
  expect((await menu()).map(item => item.textContent)).toEqual(['Models', 'Health', 'Devices', 'Profile', 'Run setup again'])
})

it('shows the saved daily hour and lets the person turn the summary off', async () => {
  await settings('models')
  const select = [...container.querySelectorAll('label select')].find(field => field.labels[0].textContent.includes('Daily summary'))
  expect([...select.options].map(option => option.text)).toEqual(['Off', ...Array.from({ length: 17 }, (_, index) => `${String(index + 6).padStart(2, '0')}:00`)])
  expect(select.value).toBe('18')
  await act(async () => {
    select.value = 'off'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(setDailyHour).toHaveBeenCalledExactlyOnceWith(null)
  expect(select.value).toBe('off')
})
