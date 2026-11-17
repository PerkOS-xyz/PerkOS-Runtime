// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskChanges } from '../src/renderer/src/work/Dialogs'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))
let root, container, diff
const answer = {
  computer: { id: 'local', name: 'Studio' }, agent: { id: 'worker', name: 'Worker' },
  branch: 'task/one', base: 'base123', head: 'head456', readAt: 123, uncommitted: true,
  files: [{ path: 'one.txt', state: 'changed', diff: '+first\n-old' },
    { path: 'two.txt', oldPath: 'old.txt', state: 'renamed', diff: '+second' }], omitted: [],
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  diff = vi.fn().mockResolvedValue(answer)
  window.perkos = { tasks: { diff } }
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete window.perkos })
const click = text => act(async () => [...container.querySelectorAll('button')].find(button => button.textContent.includes(text)).click())

it('shows live context, selects individual colored diffs and refreshes', async () => {
  await act(async () => root.render(<TaskChanges taskId="task-one" working />))
  expect(container.textContent).toContain('Work in progress')
  await click('Show the changes')
  expect(diff).toHaveBeenCalledWith('task-one')
  for (const text of ['Studio', 'Worker', 'task/one', 'base123', 'head456', 'Uncommitted work']) expect(container.textContent).toContain(text)
  expect(container.querySelector('pre').textContent).toContain('+first')
  expect(container.querySelector('[data-line="add"]').textContent).toContain('+first')
  await click('two.txt')
  expect(container.querySelector('pre').textContent).toContain('+second')
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'missing-folder', message: 'The task’s folder no longer exists.' })
  await click('Refresh')
  expect(container.querySelector('pre')).toBeNull()
  expect(container.textContent).toContain('The task’s folder no longer exists.')
  expect(diff).toHaveBeenCalledTimes(2)
})

it('allows retrying a failed transport read', async () => {
  diff.mockRejectedValueOnce(new Error('connection lost'))
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('Show the changes')
  expect(container.querySelector('[role="alert"]').textContent).toContain('connection lost')
  await click('Show the changes')
  expect(container.querySelector('pre')).not.toBeNull()
})

