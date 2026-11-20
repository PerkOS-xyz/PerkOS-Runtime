// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LogsSection } from '../src/renderer/src/settings/LogsSection'
import { OnDevice } from '../src/renderer/src/remote/device'

const first = {
  ts: '2026-11-18T14:00:00.000Z', computer: 'Local', nodeId: 'local', level: 'warn', event: 'task.retry',
  taskCode: 'RT-42', msg: 'Retry scheduled', data: { attempt: 2 },
}
const older = { ...first, ts: '2026-11-18T13:00:00.000Z', computer: 'Studio', nodeId: 'studio', event: 'task.started' }
const computers = [{ id: 'away', name: 'Laptop', answered: false, truncated: false, error: 'Offline' }]

let container
let root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function fixture() {
  return {
    nodes: { self: async () => ({ id: 'local' }), list: async () => [{ id: 'studio', name: 'Studio' }] },
    projects: { list: async () => [{ id: 'runtime', name: 'Runtime changes' }] },
    logs: {
      queryAll: vi.fn(async filter => filter.cursor
        ? { entries: [older], computers, cursor: null }
        : { entries: [first], computers, cursor: 'older-page' }),
      export: vi.fn(async () => true),
    },
  }
}

const button = label => [...container.querySelectorAll('button')].find(item => item.textContent === label)
const field = name => container.querySelector(`[name="${name}"]`)

it('applies the filters, expands data, loads more and exports the applied selection', async () => {
  const api = fixture()
  await act(async () => { root.render(<LogsSection api={api} />) })
  const trigger = label => container.querySelector(`button[aria-label="${label}"]`)
  const options = () => [...container.querySelectorAll('[role="option"]')]
  const choose = async (label, value) => {
    await act(async () => { trigger(label).click() })
    await act(async () => { options().find(option => option.textContent === value).click() })
  }
  expect(trigger('Computer').textContent).toBe('This computer')
  await act(async () => { trigger('Computer').click() })
  expect(options().map(option => option.textContent)).toEqual(['This computer', 'All computers', 'Studio'])
  await act(async () => { options()[0].click() })
  expect(trigger('Time').textContent).toBe('Last 24 hours')
  const [initial, targets] = api.logs.queryAll.mock.calls[0]
  expect(targets).toEqual(['local'])
  expect(Date.parse(initial.to) - Date.parse(initial.from)).toBe(86_400_000)
  expect(container.textContent).toContain('Laptop · Offline')
  expect(container.textContent).toContain('Retry scheduled')
  expect(container.querySelector('time').textContent).toBe(new Date(first.ts).toLocaleString())

  await choose('Time', 'Custom range')
  await choose('Computer', 'All computers')
  await choose('Minimum level', 'warn')
  expect(button('Export').disabled).toBe(true)
  await act(async () => {
    field('from').value = '2026-11-18T00:00'
    field('to').value = '2026-11-18T23:00'
    field('eventPrefix').value = 'task.'
    field('taskCode').value = 'RT-42'
    field('projectId').value = 'runtime'
    button('Apply filters').click()
  })
  const filter = {
    from: new Date('2026-11-18T00:00').toISOString(), to: new Date('2026-11-18T23:00').toISOString(),
    level: 'warn', eventPrefix: 'task.', taskCode: 'RT-42', projectId: 'runtime',
  }
  expect(api.logs.queryAll).toHaveBeenLastCalledWith(filter, 'all')
  expect(button('task.retry').getAttribute('aria-expanded')).toBe('false')
  await act(async () => { button('task.retry').click() })
  expect(JSON.parse(container.querySelector('pre').textContent)).toEqual({ attempt: 2 })
  await act(async () => { button('Load more').click() })
  expect(api.logs.queryAll).toHaveBeenLastCalledWith({ ...filter, cursor: 'older-page' }, 'all')
  expect([...container.querySelectorAll('tbody time')].map(time => time.dateTime)).toEqual([first.ts, older.ts])
  expect(button('task.retry').getAttribute('aria-expanded')).toBe('true')
  expect(button('Load more')).toBeUndefined()

  await act(async () => { button('Export').click() })
  expect(api.logs.export).toHaveBeenCalledExactlyOnceWith(filter, 'all')
  expect(container.textContent).toContain('Logs saved.')
})

it('hides export on paired devices', async () => {
  await act(async () => { root.render(<OnDevice.Provider value><LogsSection api={fixture()} /></OnDevice.Provider>) })
  expect(container.textContent).toContain('Retry scheduled')
  expect(button('Export')).toBeUndefined()
})
