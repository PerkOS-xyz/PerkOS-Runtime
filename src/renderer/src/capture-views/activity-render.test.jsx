// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { captureComponent } from '../capture-views'
import { isActivityTab } from '../activity/ActivityView'
import activityViews from './activity.shot.mjs'

const expectedContent = {
  usage: ['Usage', '28.4K tokens'],
  health: ['Health', 'MacBook Pro'],
  logs: ['Logs', 'task.finished'],
}

it('registers every Activity capture with sample data expectations', () => {
  expect(activityViews.map(({ name }) => name).sort()).toEqual(Object.keys(expectedContent).sort())
})

it.each(activityViews)('renders $name as a capture of Activity with sample data', async ({ name: view, ready }) => {
  const [label, sample] = expectedContent[view]
  expect(isActivityTab(view)).toBe(true)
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
    expect(host.querySelector(ready)).not.toBeNull()
    expect(host.querySelector('main').textContent).toContain(sample)
  } finally {
    act(() => root.unmount())
    history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  }
})
