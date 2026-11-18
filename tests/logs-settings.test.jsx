// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LogsSection } from '../src/renderer/src/settings/LogsSection'

it('renders the journal filters, expands a line, loads the next page and exports the displayed selection', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const entry = { ts: '2026-11-17T13:00:00Z', computer: 'Laptop', level: 'warn', event: 'review.failed', taskCode: 'TASK-5', msg: 'Try again', data: { retries: 2 } }
  const older = { ...entry, ts: '2026-11-17T12:00:00Z', msg: 'Earlier failure' }
  const queryAll = vi.fn().mockResolvedValue({ entries: [entry], cursor: 'next', computers: [{ id: 'studio', name: 'Studio', answered: false, error: 'Offline' }] })
  const save = vi.fn().mockResolvedValue(true)
  const api = {
    logs: { queryAll, export: save },
    nodes: { self: async () => ({ id: 'laptop' }), list: async () => [{ id: 'studio', name: 'Studio' }] },
    projects: { list: async () => [{ id: 'p', name: 'Website' }] },
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const button = label => [...container.querySelectorAll('button')].find(node => node.textContent === label)
  const select = label => [...container.querySelectorAll('label')].find(node => node.firstChild.textContent === label).querySelector('select')
  try {
    await act(async () => root.render(<LogsSection api={api} />))
    for (const label of ['Computer', 'Time', 'Minimum level', 'Event prefix', 'Task code', 'Project']) expect(container.textContent).toContain(label)
    expect(container.textContent).toContain('Studio: Offline')
    expect(container.querySelector('tbody').textContent).toContain('Try again')
    await act(async () => button('review.failed').click())
    expect(container.querySelector('pre').textContent).toContain('"retries": 2')
    await act(async () => {
      select('Computer').value = 'all'
      select('Computer').dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => button('Apply filters').click())
    expect(queryAll).toHaveBeenLastCalledWith(expect.objectContaining({ from: expect.any(String), to: expect.any(String) }), 'all')
    queryAll.mockResolvedValueOnce({ entries: [older], computers: [], cursor: null })
    await act(async () => button('Load more').click())
    expect(queryAll).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'next' }), 'all')
    expect(container.querySelector('tbody').textContent).toContain('Earlier failure')
    await act(async () => button('Export').click())
    const [filter, computers] = save.mock.calls[0]
    expect(computers).toBe('all')
    expect(filter).toMatchObject({ from: queryAll.mock.lastCall[0].from, to: queryAll.mock.lastCall[0].to })
    expect(container.textContent).toContain('Logs saved.')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
