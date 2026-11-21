// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { captureComponent } from '../capture-views'
import { isActivityTab } from '../activity/ActivityView'

const groups = '.perkos/proof/shots'
const shots = readdirSync(groups).filter(name => name.endsWith('.json')).sort()
  .flatMap(name => JSON.parse(readFileSync(`${groups}/${name}`, 'utf8')))

it.each([
  ['usage', 'Usage', '.usage-days', '28.4K tokens'],
  ['health', 'Health', '.health-computers', 'MacBook Pro'],
  ['logs', 'Logs', '.logs-table', 'task.finished'],
])('renders %s as a capture of Activity with sample data', async (view, label, selector, sample) => {
  expect(isActivityTab(view)).toBe(true)
  expect(shots.slice(0, 8)).toContainEqual({ size: '1280x800', view })
  history.replaceState({}, '', `/?shot=${view}`)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    const Capture = captureComponent(new URLSearchParams(location.search))
    await act(async () => root.render(<Capture />))
    expect(host.querySelector('#app-sidebar [aria-current="page"]').textContent).toBe('Activity')
    expect(host.querySelector('main h1').textContent).toBe('Activity')
    expect(host.querySelector('main [aria-current="page"]').textContent).toBe(label)
    expect(host.querySelector(`[data-shot-ready] ${selector}`)).not.toBeNull()
    expect(host.querySelector('main').textContent).toContain(sample)
  } finally {
    act(() => root.unmount())
    history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  }
})
