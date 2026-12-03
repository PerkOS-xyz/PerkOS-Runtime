// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { DEFAULT_NOTICE_PREFS, NOTICE_KINDS } from '../src/shared/notice-prefs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Stand in for sections that require their own settings fixtures.
vi.mock('../src/renderer/src/settings/AccountSection', () => ({ AccountSection: () => null }))
vi.mock('../src/renderer/src/settings/RuntimeSection', () => ({ RuntimeSection: ({ title }) => <section><h3>{title}</h3></section> }))
vi.mock('../src/renderer/src/settings/FreeProviders', () => ({ FreeProviders: () => null }))
vi.mock('../src/renderer/src/settings/DevicesSection', () => ({ DevicesSection: () => null }))
const { SettingsView } = await import('../src/renderer/src/settings/SettingsView')
const { UserMenu } = await import('../src/renderer/src/settings/UserMenu')

let container
let root
const onTab = vi.fn()
let dailyHour
let noticePrefs
let computer
let listener
const setDailyHour = vi.fn(async value => { dailyHour = value; return dailyHour })
const setPrefs = vi.fn(async patch => { noticePrefs = { ...noticePrefs, ...patch }; return noticePrefs })
const sendTest = vi.fn(async () => {})
const setBuilderLimit = vi.fn(async value => value)
const updateComputer = async patch => {
  computer = { ...computer, ...patch }
  listener?.({ type: 'computer', computer })
}
const keepLatest = vi.fn(on => updateComputer({ keepLatest: on }))
const updateEvenWhenBusy = vi.fn(on => updateComputer({ updateWhenIdle: on }))
const reopenGeneral = async () => {
  act(() => root.unmount())
  root = createRoot(container)
  await settings('general')
}
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const settings = async tab => {
  await act(async () => { root.render(<SettingsView tab={tab} onTab={onTab} runtimes={[]} connections={[]} profile={{ name: 'Ana', introduced: true }} onProfile={() => {}} onRunSetup={() => {}} />) })
  await settle()
}
const tabs = () => [...container.querySelectorAll('.settings-tab')].map(tab => tab.textContent)
const control = label => container.querySelector(`button[aria-label="${label}"]`)
const options = () => [...container.querySelectorAll('[role="option"]')]
const click = async button => { await act(async () => { button.click() }) }
const headings = () => [...container.querySelectorAll('h3')].map(heading => heading.textContent)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTab.mockClear()
  setBuilderLimit.mockClear()
  setDailyHour.mockClear()
  keepLatest.mockClear()
  updateEvenWhenBusy.mockClear()
  setPrefs.mockClear()
  sendTest.mockClear()
  dailyHour = 18
  noticePrefs = { ...DEFAULT_NOTICE_PREFS, conflicts: false }
  computer = { updatesSupported: true, keepLatest: true }
  listener = undefined
  vi.stubGlobal('perkos', {
    reports: { dailyHour: async () => dailyHour, setDailyHour },
    notices: { prefs: async () => noticePrefs, setPrefs, test: sendTest },
    nodes: { builderLimit: async () => 'auto', setBuilderLimit, self: async () => computer, keepLatest, updateEvenWhenBusy,
      workFolder: async () => ({ path: '/data', defaultPath: '/data', available: true, disks: [] }) },
    onEvent: callback => { listener = callback; return () => { listener = undefined } },
    router: { takes: async () => true },
    runtimes: { refresh: vi.fn(async () => {}) },
  })
  window.runtimeSpeech = { status: async () => ({ installed: true, bytes: 1, model: 'small', chosen: true, fits: 'small', models: [{ id: 'small', label: 'Small', about: 'For a computer with little memory.', credit: 'Made by one', bytes: 104_253_757, installed: true }] }) }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.runtimeSpeech; vi.unstubAllGlobals() })

it('shows three General cards with shared controls and saves and reloads both update options', async () => {
  await settings('computer')
  const latest = 'Keep this computer on the latest version'
  const idle = 'Restart automatically when idle'
  expect(control(latest)).toBeNull()
  expect(control(idle)).toBeNull()
  await settings('general')
  expect(headings()).toEqual(['Notifications', 'Daily summary', 'Updates'])
  expect(container.querySelector('select, input[type="checkbox"]')).toBeNull()
  for (const label of [latest, idle]) {
    expect(control(label).getAttribute('role')).toBe('switch')
    expect(control(label).textContent).toBe(label === latest ? 'On' : 'Off')
    await click(control(label))
    expect(control(label).textContent).toBe(label === latest ? 'Off' : 'On')
  }
  expect(keepLatest).toHaveBeenCalledExactlyOnceWith(false)
  expect(updateEvenWhenBusy).toHaveBeenCalledExactlyOnceWith(true)
  await reopenGeneral()
  expect(control(latest).textContent).toBe('Off')
  expect(control(idle).textContent).toBe('On')
})

it('loads the notification settings, updates the count, and reloads saved changes', async () => {
  await settings('general')
  const card = container.querySelector('[aria-labelledby="notifications-title"]')
  const count = card.querySelector('[aria-live]')
  expect(control('Low disk space').textContent).toBe('On')
  expect(count.textContent).toBe(`${NOTICE_KINDS.length - 1} of ${NOTICE_KINDS.length} on`)
  expect(card.querySelectorAll('[role="switch"]')).toHaveLength(NOTICE_KINDS.length + 1)
  for (const { id, label } of NOTICE_KINDS) {
    const wasOn = id !== 'conflicts'
    expect(control(label).textContent).toBe(wasOn ? 'On' : 'Off')
    await click(control(label))
    expect(setPrefs).toHaveBeenLastCalledWith({ [id]: !wasOn })
    expect(count.textContent).toBe(`${Object.values(noticePrefs).filter(Boolean).length} of ${NOTICE_KINDS.length} on`)
  }
  await reopenGeneral()
  for (const { id, label } of NOTICE_KINDS) {
    expect(control(label).textContent).toBe(id === 'conflicts' ? 'On' : 'Off')
  }
  expect(container.querySelector('[aria-live="polite"]').textContent).toBe(`1 of ${NOTICE_KINDS.length} on`)
})

it('loads and saves the in-app notice switch', async () => {
  localStorage.setItem('perkos.toasts', 'off')
  await settings('general')
  const toggle = control('Notices inside the app')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  await click(toggle)
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(localStorage.getItem('perkos.toasts')).toBeNull()
  await click(toggle)
  expect(localStorage.getItem('perkos.toasts')).toBe('off')
  await reopenGeneral()
  expect(control('Notices inside the app').getAttribute('aria-checked')).toBe('false')
  localStorage.removeItem('perkos.toasts')
})

it('sends a test notification from General', async () => {
  await settings('general')
  await click([...container.querySelectorAll('button')].find(button => button.textContent === 'Send test'))
  expect(sendTest).toHaveBeenCalledOnce()
  expect(container.querySelector('[role="status"]').textContent).toContain('Test notice sent.')
})

it('gives Voice its own section beside Models', async () => {
  await settings('models')
  expect(window.perkos.runtimes.refresh).toHaveBeenCalledOnce()
  expect(tabs()).toEqual(['General', 'This computer', 'Models', 'Voice', 'Devices', 'Themes', 'Account'])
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

it('shows Auto and computer-wide builder limits up to 25 and saves the selected value', async () => {
  await settings('computer')
  const select = control('Builder runs at once on this computer')
  expect(select.textContent).toBe('Auto')
  await click(select)
  expect(options().map(option => option.textContent)).toEqual(['Auto', ...Array.from({ length: 25 }, (_, index) => String(index + 1))])
  expect(options()[0].getAttribute('aria-selected')).toBe('true')
  expect(document.activeElement).toBe(options()[0])
  await act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
  })
  expect(document.activeElement).toBe(options()[25])
  await click(options()[3])
  expect(setBuilderLimit).toHaveBeenCalledExactlyOnceWith(3)
  expect(select.textContent).toBe('3')
  expect(document.activeElement).toBe(select)
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved. This computer now runs up to 3 builders at once.')
  await click(select)
  await act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(options()).toEqual([])
  expect(document.activeElement).toBe(select)
  expect(setBuilderLimit).toHaveBeenCalledOnce()

  await click(select)
  await click(options()[0])
  expect(select.textContent).toBe('Auto')
  expect(container.querySelector('[role="status"]').textContent).toBe('Saved. This computer now sets its builder limit automatically.')

  setBuilderLimit.mockRejectedValueOnce(new Error('Disk unavailable'))
  await click(select)
  await click(options()[4])
  expect(select.textContent).toBe('Auto')
  expect(container.querySelector('[role="alert"]').textContent).toContain('Could not save the builder limit.')
  expect(container.textContent).not.toContain('Saved. This computer')
})

it('shows live pressure and explains a zero builder limit only while pressure holds it', async () => {
  const listeners = new Set()
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  window.perkos.nodes.watchLoad = vi.fn(async () => {})
  await settings('computer')
  const builder = control('Builder runs at once on this computer')
  const notice = () => builder.closest('.setting-row').querySelector('[role="status"]')
  const card = container.querySelector('[aria-labelledby="computer-load-title"]')
  const values = () => [...card.querySelectorAll('dd')].map(value => value.textContent)
  expect(notice()).toBeNull()
  expect(values()).toEqual(Array(5).fill('Unavailable'))
  expect(container.querySelector('select, input[type="checkbox"]')).toBeNull()

  const sample = {
    cpuBusy: 42, cores: 8, loadAverage: [2, 2, 2],
    memoryFreePercent: 7, memoryUsedBytes: 30 * 1024 ** 3, swapUsedPercent: 89,
    diskFreeBytes: 100 * 1024 ** 3, work: { agents: 1, checks: 0, reviews: 0, merges: 0, queued: 0 },
  }
  let at = 0
  const load = async (memoryPressure, builders) => {
    const latest = { ...sample, at: ++at, limits: { builders, checks: 2 } }
    await act(async () => {
      for (const receive of listeners) receive({ type: 'nodes/load', local: { latest, memoryPressure, series: [latest] }, linked: {} })
    })
  }

  await load(false, 0)
  expect(notice()).toBeNull()
  await load(true, 2)
  expect(notice()).toBeNull()
  await load(true, 0)
  expect(notice().textContent).toBe('New builder runs are held at zero. Memory pressure · 7% memory free, 89% swap used.')
  expect([...card.querySelectorAll('dt')].map(label => label.textContent)).toEqual([
    'Memory', 'Swap', 'Processor', 'Active builder runs', 'Free disk',
  ])
  expect(values()).toEqual(['7% free', '89% used', '42% busy', '1', '100.0 GiB'])
  await load(false, 2)
  expect(notice()).toBeNull()

  await settings('general')
  expect(window.perkos.nodes.watchLoad.mock.calls).toEqual([[true], [false]])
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

it('has no Voice section where the window cannot hear, such as a paired phone', async () => {
  delete window.runtimeSpeech
  await settings('models')
  expect(tabs()).toEqual(['General', 'This computer', 'Models', 'Devices', 'Themes', 'Account'])
  // Were it ever opened on that section, nothing of the voice would show there.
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
  expect(items.map(item => item.textContent)).toEqual(['General', 'Themes', 'Models', 'Voice', 'Devices', 'Account', 'Run setup again', 'Health'])
  await click(items.find(item => item.textContent === 'Voice'))
  expect(onSettings).toHaveBeenCalledExactlyOnceWith('voice')
  await click(container.querySelector('.user-row'))
  await click([...container.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === 'Health'))
  expect(onSettings).toHaveBeenLastCalledWith('health')
  act(() => root.unmount()); root = createRoot(container)
  delete window.runtimeSpeech
  expect((await menu()).map(item => item.textContent)).toEqual(['General', 'Themes', 'Models', 'Devices', 'Account', 'Run setup again', 'Health'])
})

it('shows the saved daily hour and lets the person turn the summary off', async () => {
  await settings('general')
  const select = control('Daily summary')
  expect(select.textContent).toBe('18:00')
  await click(select)
  expect(options().map(option => option.textContent)).toEqual(['Off', ...Array.from({ length: 17 }, (_, index) => `${String(index + 6).padStart(2, '0')}:00`)])
  await click(options()[0])
  expect(setDailyHour).toHaveBeenCalledExactlyOnceWith(null)
  expect(select.textContent).toBe('Off')
  await reopenGeneral()
  expect(control('Daily summary').textContent).toBe('Off')
  await click(control('Daily summary'))
  await click(options().find(option => option.textContent === '22:00'))
  expect(setDailyHour).toHaveBeenLastCalledWith(22)
  await reopenGeneral()
  expect(control('Daily summary').textContent).toBe('22:00')
})

it('filters by setting name across sections and clears search when navigating', async () => {
  await settings('models')
  const input = container.querySelector('input[type="search"]')
  const search = async value => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await search('  DAILY SUM  ')
  const results = () => [...container.querySelectorAll('.settings-results strong')].map(result => result.textContent)
  expect(results()).toEqual(['Daily summary'])
  expect(container.querySelector('select, input[type="checkbox"]')).toBeNull()
  await click(container.querySelector('.settings-results button'))
  expect(onTab).toHaveBeenLastCalledWith('general')
  await settings('general')
  expect(control('Daily summary').textContent).toBe('18:00')
  await search('Light theme')
  expect(results()).toEqual(['Light theme'])
  for (const formerSection of ['Usage', 'Health', 'Logs']) {
    await search(formerSection)
    expect(container.querySelector('[role="status"]').textContent).toBe('No settings found.')
  }
  await click([...container.querySelectorAll('.settings-tab')].find(button => button.textContent === 'Models'))
  expect(input.value).toBe('')
  expect(onTab).toHaveBeenLastCalledWith('models')
})
