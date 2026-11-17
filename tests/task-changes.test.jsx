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


it('offers saved versions in the existing file browser and compares reviewed with merged', async () => {
  diff.mockResolvedValueOnce({ ...answer, reviewedAndMerged: 'different', versions: [
    { name: 'What the reviewer saw', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'The recorded tree is no longer available.' },
    { name: 'What was approved', comparedWith: 'Task base abc', files: [], omitted: [] },
    { name: 'What was merged', comparedWith: 'Task base abc', files: answer.files, omitted: [] },
    { name: 'Compare reviewed with merged', comparedWith: 'What the reviewer saw', files: [{ path: 'menu.txt', state: 'changed', diff: '-Soup\n+Bread' }], omitted: [] },
    { name: 'Now in the folder', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'The task’s folder no longer exists.' },
  ] })
  await act(async () => root.render(<TaskChanges taskId="done-task" />))
  await click('Show the changes')
  expect(container.textContent).toContain('are different.')
  expect(container.textContent).toContain('What the reviewer saw: The recorded tree is no longer available.')
  expect(container.textContent).toContain('Compared with: Task base abc')
  expect([...container.querySelectorAll('option')].map(option => option.textContent)).toContain('What was approved')
  await act(async () => {
    const select = container.querySelector('select')
    select.value = '3'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(container.querySelector('nav').textContent).toContain('menu.txt')
  expect(container.querySelector('pre').textContent).toContain('+Bread')
  expect(container.textContent).toContain('Compared with: What the reviewer saw')
})

it('names each unavailable version on an offline computer', async () => {
  const message = 'Kitchen is offline.'
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'unreachable', versions:
    ['What the reviewer saw', 'What was approved', 'What was merged', 'Now in the folder'].map(name => ({
      name, comparedWith: 'Unavailable while the computer cannot be reached', files: [], omitted: [], reason: message,
    })),
  })
  await act(async () => root.render(<TaskChanges taskId="done-task" />))
  await click('Show the changes')
  const select = container.querySelector('select')
  for (let index = 0; index < 4; index++) {
    await act(async () => { select.value = String(index); select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(container.textContent).toContain(select.options[index].textContent + ': ' + message)
  }
})

it('starts with the current files while work is in progress', async () => {
  diff.mockResolvedValueOnce({ ...answer, versions: [
    { name: 'What the reviewer saw', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'This version was not recorded.' },
    { name: 'Now in the folder', comparedWith: 'Task base abc', files: answer.files, omitted: [] },
  ] })
  await act(async () => root.render(<TaskChanges taskId="working-task" working />))
  await click('Show the changes')
  expect(container.querySelector('select').selectedOptions[0].textContent).toBe('Now in the folder')
  expect(container.querySelector('pre').textContent).toContain('+first')
})

it('shows the no-folder sentence even when saved versions are offered', async () => {
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'no-folder', message: 'This task has no folder yet.',
    versions: [
      { name: 'What the reviewer saw', comparedWith: 'Unavailable', files: [], omitted: [], reason: 'The repository folder is unavailable on this computer.' },
      { name: 'Now in the folder', comparedWith: 'Unavailable', files: [], omitted: [], reason: 'This task has no folder yet.' },
    ] })
  await act(async () => root.render(<TaskChanges taskId="new-task" />))
  await click('Show the changes')
  expect([...container.querySelectorAll('[role="status"]')].some(node => node.textContent === 'This task has no folder yet.')).toBe(true)
})
