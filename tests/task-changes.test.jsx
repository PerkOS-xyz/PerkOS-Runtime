// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskChanges } from '../src/renderer/src/work/Dialogs'

let root, container
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
})

it('offers versions with their comparison and opens the changed files', async () => {
  window.perkos = { tasks: { diff: vi.fn().mockResolvedValue({
    reviewedAndMerged: 'different',
    versions: [
      { name: 'What the reviewer saw', comparedWith: 'Starting commit abc', files: [], reason: 'The commit is gone.' },
      { name: 'What was merged', comparedWith: 'Starting commit abc', files: [] },
      { name: 'Compare reviewed with merged', comparedWith: 'What the reviewer saw', files: [{ path: 'menu.txt', diff: '-Soup\n+Bread\n' }] },
    ],
  }) } }
  await act(() => root.render(<TaskChanges taskId="done-task" />))
  await act(() => container.querySelector('button').click())
  expect(container.textContent).toContain('are different.')
  expect(container.textContent).toContain('What the reviewer saw: The commit is gone.')
  expect(container.textContent).toContain('Compared with: Starting commit abc')
  await act(() => {
    const select = container.querySelector('select')
    select.value = '2'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(container.querySelector('summary').textContent).toBe('menu.txt')
  expect(container.querySelector('pre').textContent).toContain('+Bread')
  expect(container.textContent).toContain('Compared with: What the reviewer saw')
})

it('identifies all versions when the task computer is offline', async () => {
  window.perkos = { tasks: { diff: vi.fn().mockRejectedValue(new Error('Kitchen is offline.')) } }
  await act(() => root.render(<TaskChanges taskId="done-task" />))
  await act(() => container.querySelector('button').click())
  expect([...container.querySelectorAll('option')].map(option => option.textContent)).toEqual([
    'What the reviewer saw', 'What was approved', 'What was merged', 'Now in the folder',
  ])
  expect(container.textContent).toContain('What the reviewer saw: Kitchen is offline.')
})
