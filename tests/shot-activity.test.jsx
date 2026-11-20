// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { isActivityTab } from '../src/renderer/src/activity/ActivityView'
import { ShotActivity } from '../src/renderer/src/ShotActivityPage'

const shots = JSON.parse(readFileSync('.perkos/proof/shots.json', 'utf8'))

it.each([
  ['usage', 'Usage', '.usage-days', '28.4K tokens'],
  ['health', 'Health', '.health-computers', 'MacBook Pro'],
  ['logs', 'Logs', '.logs-table', 'task.finished'],
])('renders %s as a capture of Activity with sample data', async (view, label, selector, sample) => {
  expect(shots.slice(0, 8)).toContainEqual({ size: '1280x800', view })
  expect(isActivityTab(view)).toBe(true)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ShotActivity initialTab={view} />))
    expect(host.querySelector('#app-sidebar [aria-current="page"]').textContent).toBe('Activity')
    expect(host.querySelector('main h1').textContent).toBe('Activity')
    expect(host.querySelector('main [aria-current="page"]').textContent).toBe(label)
    expect(host.querySelector(`[data-shot-ready] ${selector}`)).not.toBeNull()
    expect(host.querySelector('main').textContent).toContain(sample)
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
